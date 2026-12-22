//! Window layering on the Windows desktop.
//!
//! - Wallpaper windows go *behind* the desktop icons. The classic trick wallpaper
//!   engines use: ask Explorer (Progman) to spawn a WorkerW window between the
//!   icons and the wallpaper, then parent our window into it. Windows 11 24H2
//!   moved that WorkerW to be a child of Progman, so we look in both places.
//! - The control layer goes *on* the desktop: above the icons, below your apps.
//!   It is owned by the window that holds the icons, and is slotted into the
//!   z-order directly above that window, so icons never draw over it and
//!   "Show desktop" (Win+D) leaves it alone like the icons.
//! - The desktop icons themselves can be hidden while Wallsong runs. Only the
//!   icon list view is hidden (ShowWindow), never Explorer's "Show desktop
//!   icons" setting. However Wallsong ends, something shows them again: quitting,
//!   a crash (panic hook), Ctrl+C or a closed terminal (console handler), and for
//!   End task or a dev rebuild, the icon guard (a second wallsong.exe that waits
//!   for the first to end). Explorer also shows the list again when it restarts.

use std::ffi::c_void;

use tauri::WebviewWindow;
use windows::core::{w, Interface, BOOL, BSTR, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, COLORREF, HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, IDispatch, IServiceProvider, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Power::{SetThreadExecutionState, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::Graphics::Gdi::{ClientToScreen, GetMonitorInfoW, ScreenToClient, MonitorFromRect, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY};
use windows::Win32::UI::Shell::{
    IShellBrowser, IShellDispatch2, IShellFolderViewDual, IShellView, IShellWindows, SHGetSetSettings, ShellWindows, CSIDL_DESKTOP, SHELLSTATEA,
    SID_STopLevelBrowser, SSF_HIDEICONS, SVGIO_BACKGROUND, SWC_DESKTOP, SWFO_NEEDDISPATCH,
    SHQueryUserNotificationState, QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, FindWindowW, GetAncestor, GetClassNameW, GetClientRect, GetCursorPos, GetForegroundWindow, GetParent, GetSystemMetrics,
    GetWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed, SendMessageTimeoutW,
    SetLayeredWindowAttributes, SetParent, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWLP_HWNDPARENT, GWL_EXSTYLE, GWL_STYLE, GW_CHILD,
    GW_HWNDNEXT, GW_HWNDPREV, HWND_TOP, LWA_ALPHA, SMTO_NORMAL, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE, SW_SHOW, SW_SHOWNA, WS_CHILD, WS_EX_LAYERED, WS_EX_NOREDIRECTIONBITMAP,
    WS_POPUP, WindowFromPoint, GA_ROOT,
};

/// Undocumented Progman message that creates the WorkerW layer.
const SPAWN_WORKERW: u32 = 0x052C;

/// A rectangle in physical screen pixels.
#[derive(Clone, Copy, Debug)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

pub fn hwnd_of(window: &WebviewWindow) -> Result<HWND, String> {
    // Tauri may link a different `windows` crate version, so pass the raw handle across.
    let raw = window.hwnd().map_err(|e| format!("no window handle: {e}"))?.0 as *mut c_void;
    Ok(HWND(raw))
}

struct Found {
    /// The top-level window holding the icons (SHELLDLL_DefView).
    icons: Option<HWND>,
    /// The WorkerW that follows it, where wallpapers draw.
    layer: Option<HWND>,
}

unsafe extern "system" fn find_icons_host(top: HWND, lparam: LPARAM) -> BOOL {
    let out = &mut *(lparam.0 as *mut Found);
    if FindWindowExW(Some(top), None, w!("SHELLDLL_DefView"), PCWSTR::null()).is_ok() {
        out.icons = Some(top);
        if let Ok(worker) = FindWindowExW(None, Some(top), w!("WorkerW"), PCWSTR::null()) {
            out.layer = Some(worker);
        }
    }
    BOOL(1) // keep enumerating
}

/// Looks through the top-level windows for the one holding the icons
/// (SHELLDLL_DefView) and the WorkerW after it. On Windows 11 24H2 the icons
/// host is Progman itself.
fn search_desktop() -> Found {
    let mut found = Found { icons: None, layer: None };
    unsafe {
        let _ = EnumWindows(Some(find_icons_host), LPARAM(&mut found as *mut _ as isize));
    }
    found
}

struct DesktopLayer {
    progman: HWND,
    defview: Option<HWND>,
    classic_worker: Option<HWND>,
    raised: bool,
}

/// Asks Explorer to create the wallpaper WorkerW. Only when it's missing: every request makes
/// Explorer do work (and on 24H2+ leaves another hidden WorkerW behind).
unsafe fn spawn_workerw(progman: HWND) {
    let mut result = 0usize;
    SendMessageTimeoutW(progman, SPAWN_WORKERW, WPARAM(0xD), LPARAM(0x1), SMTO_NORMAL, 1000, Some(&mut result));
    crate::diag::log("asked Explorer to create the wallpaper WorkerW (0x052C)");
}

fn desktop_windows() -> Result<(HWND, Found), String> {
    unsafe {
        let progman = FindWindowW(w!("Progman"), PCWSTR::null())
            .map_err(|e| format!("could not find the desktop (Progman): {e}"))?;
        let mut found = search_desktop();
        if found.layer.is_none() {
            // Windows 11 24H2 and later: WorkerW lives inside Progman.
            found.layer = FindWindowExW(Some(progman), None, w!("WorkerW"), PCWSTR::null()).ok();
        }
        Ok((progman, found))
    }
}

fn resolve_desktop_layer() -> Result<DesktopLayer, String> {
    unsafe {
        let progman = FindWindowW(w!("Progman"), PCWSTR::null())
            .map_err(|e| format!("could not find the desktop (Progman): {e}"))?;
        let mut result = 0usize;
        let mut found = search_desktop();
        let defview_in_progman = FindWindowExW(Some(progman), None, w!("SHELLDLL_DefView"), PCWSTR::null()).ok();
        if defview_in_progman.is_none() && found.layer.is_none() {
            // Classic desktop without its wallpaper WorkerW yet.
            spawn_workerw(progman);
            found = search_desktop();
        }
        let progman_ex = GetWindowLongPtrW(progman, GWL_EXSTYLE) as u32;
        let raised = defview_in_progman.is_some()
            && ((progman_ex & WS_EX_NOREDIRECTIONBITMAP.0) != 0 || found.layer.is_none());
        if raised && FindWindowExW(Some(progman), None, w!("WorkerW"), PCWSTR::null()).is_err() {
            // Ensure the background WorkerW child exists under Progman on 24H2/25H2.
            let _ = SendMessageTimeoutW(progman, SPAWN_WORKERW, WPARAM(0), LPARAM(0), SMTO_NORMAL, 500, Some(&mut result));
            crate::diag::log("asked Explorer to create the wallpaper WorkerW inside Progman (0x052C)");
        }
        Ok(DesktopLayer {
            progman,
            defview: defview_in_progman,
            classic_worker: found.layer,
            raised,
        })
    }
}

fn write_attach_log(msg: &str) {
    if let Ok(appdata) = std::env::var("APPDATA") {
        let dir = std::path::PathBuf::from(appdata).join("app.wallsong.desktop");
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(dir.join("startup.log"), msg);
    }
}

/// Where the window's client area (what the webview fills) is, in screen pixels.
unsafe fn client_rect(ours: HWND) -> RECT {
    let mut c = RECT::default();
    let _ = GetClientRect(ours, &mut c);
    let mut origin = POINT::default();
    let _ = ClientToScreen(ours, &mut origin);
    RECT { left: origin.x, top: origin.y, right: origin.x + c.right, bottom: origin.y + c.bottom }
}

unsafe fn client_fits(ours: HWND, rect: Rect) -> bool {
    let c = client_rect(ours);
    c.left == rect.x && c.top == rect.y && c.right - c.left == rect.width && c.bottom - c.top == rect.height
}

/// Sizes the window so its client area, and so the webview, covers `rect` exactly. Tao keeps
/// a non-client frame on this window (11 px left/right/bottom and 2 px top at 150%), and
/// without this the old wallpaper showed through that band all the time.
unsafe fn fit_client(ours: HWND, rect: Rect, insert_after: Option<HWND>) -> bool {
    let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    for _ in 0..3 {
        if client_fits(ours, rect) {
            return true;
        }
        let mut w = RECT::default();
        let _ = GetWindowRect(ours, &mut w);
        let c = client_rect(ours);
        let (left, top) = (c.left - w.left, c.top - w.top);
        let (right, bottom) = (w.right - c.right, w.bottom - c.bottom);
        let flags = if insert_after.is_some() { SWP_NOACTIVATE } else { SWP_NOACTIVATE | SWP_NOZORDER };
        let _ = SetWindowPos(ours, insert_after, rect.x - left - vx, rect.y - top - vy, rect.width + left + right, rect.height + top + bottom, flags);
    }
    client_fits(ours, rect)
}

/// Puts a window behind the desktop icons, covering `rect` (physical screen pixels).
///
/// - On Windows 11 24H2/25H2 ("Raised Desktop", where `Progman` has `WS_EX_NOREDIRECTIONBITMAP`
///   and holds `SHELLDLL_DefView` + `WorkerW` as child siblings), parenting directly into `Progman`
///   with `WS_CHILD | WS_EX_LAYERED` and placing the window directly below `SHELLDLL_DefView`
///   (above the system wallpaper `WorkerW`) is required so DWM actually composites WebView2.
/// - On Windows 10 and Windows 11 <= 23H2, parents into the classic top-level `WorkerW`.
pub fn attach_behind_icons(window: &WebviewWindow, rect: Rect) -> Result<(), String> {
    attach(window, rect, true)
}

/// Like `attach_behind_icons`, but a window that isn't showing yet stays hidden: start-up puts
/// the main wallpaper in place first and shows it (`reveal`) once its page has painted.
pub fn attach_behind_icons_hidden(window: &WebviewWindow, rect: Rect) -> Result<(), String> {
    attach(window, rect, false)
}

/// Shows a wallpaper window that `attach_behind_icons_hidden` put in place, exactly as
/// `attach_behind_icons` shows one: through Tauri (so it knows), then its place repaired.
pub fn reveal(window: &WebviewWindow, rect: Rect) -> Result<(), String> {
    let ours = hwnd_of(window)?;
    unsafe {
        if IsWindowVisible(ours).as_bool() {
            return Ok(());
        }
        let parent = GetParent(ours).ok();
        let _ = window.show();
        let progman = FindWindowW(w!("Progman"), PCWSTR::null()).ok();
        let defview = progman.and_then(|p| FindWindowExW(Some(p), None, w!("SHELLDLL_DefView"), PCWSTR::null()).ok());
        if let (Some(progman), Some(defview), true) = (progman, defview, parent == progman) {
            // Raised desktop: showing makes tao re-apply its own styles, which drops WS_CHILD.
            let style = GetWindowLongPtrW(ours, GWL_STYLE);
            let child_style = (style & !(WS_POPUP.0 as isize)) | (WS_CHILD.0 as isize);
            if child_style != style || GetParent(ours).ok() != Some(progman) {
                SetWindowLongPtrW(ours, GWL_STYLE, child_style);
                let _ = SetParent(ours, Some(progman));
            }
            let _ = SetWindowPos(ours, Some(defview), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
            fit_client(ours, rect, Some(defview));
        } else {
            // Classic desktop: showing can detach the window again.
            if let Some(parent) = parent {
                if GetParent(ours).ok() != Some(parent) {
                    let _ = SetParent(ours, Some(parent));
                }
            }
            fit_client(ours, rect, None);
        }
        crate::diag::log(format!("shown {} ours={} visible={}", window.label(), hwnd_str(ours), IsWindowVisible(ours).as_bool()));
    }
    Ok(())
}

fn attach(window: &WebviewWindow, rect: Rect, show: bool) -> Result<(), String> {
    let ours = hwnd_of(window)?;
    let dl = resolve_desktop_layer()?;
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let x = rect.x - vx;
        let y = rect.y - vy;
        let was_visible = IsWindowVisible(ours).as_bool();
        let progman_ex = GetWindowLongPtrW(dl.progman, GWL_EXSTYLE) as u32;

        if dl.raised {
            let ex = GetWindowLongPtrW(ours, GWL_EXSTYLE);
            if (ex & (WS_EX_LAYERED.0 as isize)) == 0 {
                SetWindowLongPtrW(ours, GWL_EXSTYLE, ex | (WS_EX_LAYERED.0 as isize));
            }
            let _ = SetLayeredWindowAttributes(ours, COLORREF(0), 255, LWA_ALPHA);

            let style = GetWindowLongPtrW(ours, GWL_STYLE);
            let next_style = (style & !(WS_POPUP.0 as isize)) | (WS_CHILD.0 as isize);
            if next_style != style {
                SetWindowLongPtrW(ours, GWL_STYLE, next_style);
            }

            SetParent(ours, Some(dl.progman)).map_err(|e| format!("could not attach to Progman: {e}"))?;
            let shows = if show || was_visible { SWP_SHOWWINDOW } else { Default::default() };
            SetWindowPos(
                ours,
                dl.defview,
                x,
                y,
                rect.width,
                rect.height,
                SWP_NOACTIVATE | shows | SWP_FRAMECHANGED,
            )
            .map_err(|e| format!("could not size the wallpaper: {e}"))?;

            // Tell Tauri/Wry/WebView2 the window is visible once (config starts with visible: false).
            // Showing makes tao re-apply its own window styles, which drops WS_CHILD (and
            // WS_EX_LAYERED): the window would float as a top-level popup until the next repair.
            // Put it straight back.
            if !was_visible && show {
                let _ = window.show();
                let style = GetWindowLongPtrW(ours, GWL_STYLE);
                let child_style = (style & !(WS_POPUP.0 as isize)) | (WS_CHILD.0 as isize);
                if child_style != style || GetParent(ours).ok() != Some(dl.progman) {
                    SetWindowLongPtrW(ours, GWL_STYLE, child_style);
                    let _ = SetParent(ours, Some(dl.progman));
                }
            }
            if let Some(defview) = dl.defview {
                let _ = SetWindowPos(
                    ours,
                    Some(defview),
                    x,
                    y,
                    rect.width,
                    rect.height,
                    SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
            fit_client(ours, rect, dl.defview);
        } else {
            let layer = dl.classic_worker.unwrap_or(dl.progman);
            SetParent(ours, Some(layer)).map_err(|e| format!("could not attach to the desktop: {e}"))?;
            let shows = if show || was_visible { SWP_SHOWWINDOW } else { Default::default() };
            SetWindowPos(
                ours,
                None,
                x,
                y,
                rect.width,
                rect.height,
                SWP_NOZORDER | SWP_NOACTIVATE | shows | SWP_FRAMECHANGED,
            )
            .map_err(|e| format!("could not size the wallpaper: {e}"))?;
            if !was_visible && show {
                let _ = window.show();
                // As above: showing can detach the window again.
                if GetParent(ours).ok() != Some(layer) {
                    let _ = SetParent(ours, Some(layer));
                }
            }
            fit_client(ours, rect, None);
        }

        let after_parent = GetParent(ours).unwrap_or_default();
        let after_vis = IsWindowVisible(ours).as_bool();
        let after_style = GetWindowLongPtrW(ours, GWL_STYLE);
        let after_ex = GetWindowLongPtrW(ours, GWL_EXSTYLE);
        let mut after_rect = RECT::default();
        let _ = GetWindowRect(ours, &mut after_rect);
        let child_worker = dl
            .defview
            .and_then(|dv| FindWindowExW(Some(dl.progman), Some(dv), w!("WorkerW"), PCWSTR::null()).ok());
        write_attach_log(&format!(
            "label={} raised={} progman=0x{:X} progman_ex=0x{:X} defview={:?} child_worker={:?} classic_worker={:?}\nours=0x{:X} parent=0x{:X} vis={} style=0x{:X} ex=0x{:X} target=({},{},{}x{}) rect=({},{},{}x{})\n",
            window.label(),
            dl.raised,
            dl.progman.0 as usize,
            progman_ex,
            dl.defview.map(|h| format!("0x{:X}", h.0 as usize)),
            child_worker.map(|h| format!("0x{:X}", h.0 as usize)),
            dl.classic_worker.map(|h| format!("0x{:X}", h.0 as usize)),
            ours.0 as usize,
            after_parent.0 as usize,
            after_vis,
            after_style,
            after_ex,
            x,
            y,
            rect.width,
            rect.height,
            after_rect.left,
            after_rect.top,
            after_rect.right - after_rect.left,
            after_rect.bottom - after_rect.top,
        ));
        crate::diag::log(format!(
            "embed {} ours={} parent={} visible={} rect={},{} {}x{} layout={}",
            window.label(),
            hwnd_str(ours),
            hwnd_str(after_parent),
            after_vis,
            after_rect.left,
            after_rect.top,
            after_rect.right - after_rect.left,
            after_rect.bottom - after_rect.top,
            layout_name()
        ));
        crate::diag::log(format!("  layers after embed: {}", describe_layers(Some(ours))));
    }
    Ok(())
}

fn hwnd_str(h: HWND) -> String {
    format!("0x{:X}", h.0 as usize)
}

/// EnumWindows walks top-level windows front to back.
unsafe extern "system" fn collect_tops(top: HWND, lparam: LPARAM) -> BOOL {
    (*(lparam.0 as *mut Vec<HWND>)).push(top);
    BOOL(1)
}

/// Which desktop layout Explorer is using, for the log.
pub fn layout_name() -> &'static str {
    unsafe {
        match FindWindowW(w!("Progman"), PCWSTR::null()) {
            Ok(progman) if FindWindowExW(Some(progman), None, w!("SHELLDLL_DefView"), PCWSTR::null()).is_ok() => "raised (24H2+: SHELLDLL_DefView and WorkerW inside Progman)",
            Ok(_) => "classic (SHELLDLL_DefView in a top-level WorkerW, wallpaper WorkerW behind it)",
            Err(_) => "none (no Progman)",
        }
    }
}

/// Progman's child windows front to back, and the top-level Progman/WorkerW windows
/// in z-order, with class names and handles (for the desktop debug log).
pub fn describe_layers(ours: Option<HWND>) -> String {
    unsafe {
        let Ok(progman) = FindWindowW(w!("Progman"), PCWSTR::null()) else { return "no Progman window".into() };
        let ex = GetWindowLongPtrW(progman, GWL_EXSTYLE) as u32;
        let mut s = format!("progman={} ex=0x{:X} children front-to-back:", hwnd_str(progman), ex);
        let mut child = GetWindow(progman, GW_CHILD).ok().filter(|h| !h.is_invalid());
        let mut n = 0;
        while let Some(c) = child {
            let mark = if Some(c) == ours { " <-OURS" } else { "" };
            let vis = if IsWindowVisible(c).as_bool() { "" } else { " hidden" };
            s.push_str(&format!(" [{} {}{}{}]", window_class_name(c), hwnd_str(c), vis, mark));
            child = GetWindow(c, GW_HWNDNEXT).ok().filter(|h| !h.is_invalid());
            n += 1;
            if n > 24 {
                s.push_str(" ...");
                break;
            }
        }
        let mut all: Vec<HWND> = Vec::new();
        let _ = EnumWindows(Some(collect_tops), LPARAM(&mut all as *mut _ as isize));
        let tops = all.iter().enumerate().filter_map(|(i, h)| {
            let class = window_class_name(*h);
            (class == "WorkerW" || class == "Progman").then_some((i, h, class))
        });
        s.push_str(&format!(" | top-level z (of {}):", all.len()));
        for (i, h, class) in tops {
            let defview = if FindWindowExW(Some(*h), None, w!("SHELLDLL_DefView"), PCWSTR::null()).is_ok() { "+DefView" } else { "" };
            let mark = if ours.map_or(false, |o| GetParent(o).ok() == Some(*h)) { " <-our parent" } else { "" };
            let vis = if IsWindowVisible(*h).as_bool() { "" } else { " hidden" };
            s.push_str(&format!(" #{i} {class} {}{defview}{vis}{mark}", hwnd_str(*h)));
        }
        s
    }
}

/// The watchdog's view of one wallpaper window: a short description (logged when it
/// changes) and whether everything is where it should be.
pub struct Health {
    pub summary: String,
    pub ok: bool,
}

/// Is the window still a child of the expected parent, visible, sized to its monitor,
/// and in the right z-order slot (directly behind the icons, in front of WorkerW)?
pub fn health(window: &WebviewWindow, rect: Rect) -> Health {
    let Ok(ours) = hwnd_of(window) else { return Health { summary: "no window handle".into(), ok: false } };
    unsafe {
        let Ok(progman) = FindWindowW(w!("Progman"), PCWSTR::null()) else { return Health { summary: "no Progman".into(), ok: false } };
        let parent = GetParent(ours).unwrap_or_default();
        let visible = IsWindowVisible(ours).as_bool();
        // What matters is the client area: the webview fills it, not the whole window.
        let r = client_rect(ours);
        let rect_ok = client_fits(ours, rect);
        let defview = FindWindowExW(Some(progman), None, w!("SHELLDLL_DefView"), PCWSTR::null()).ok();
        let (layout, parent_ok, z) = if let Some(defview) = defview {
            // Raised desktop: Progman's children must run SHELLDLL_DefView, us, then WorkerW.
            let prev = GetWindow(ours, GW_HWNDPREV).ok().filter(|h| !h.is_invalid());
            let worker = FindWindowExW(Some(progman), None, w!("WorkerW"), PCWSTR::null()).ok();
            let worker_behind = worker.map_or(true, |wk| is_below_sibling(wk, ours));
            let z_ok = prev == Some(defview) && worker_behind;
            let z = format!(
                "z: prev={} {} workerW={} {}",
                prev.map(|p| format!("{} {}", window_class_name(p), hwnd_str(p))).unwrap_or_else(|| "none(top)".into()),
                if prev == Some(defview) { "ok" } else { "WRONG" },
                worker.map(hwnd_str).unwrap_or_else(|| "none".into()),
                if worker_behind { "behind ok" } else { "IN FRONT" }
            );
            ("raised", parent == progman, (z_ok, z))
        } else {
            // Classic: we live inside the WorkerW behind the icons.
            let expected = search_desktop().layer;
            let ok = expected.map_or(false, |e| e == parent) && IsWindowVisible(parent).as_bool();
            ("classic", ok, (true, format!("z: parent visible={}", IsWindowVisible(parent).as_bool())))
        };
        let summary = format!(
            "layout={layout} ours={} parent={} ({}) visible={} client={},{} {}x{} ({}) {}",
            hwnd_str(ours),
            hwnd_str(parent),
            if parent_ok { "ok" } else { "WRONG" },
            visible,
            r.left,
            r.top,
            r.right - r.left,
            r.bottom - r.top,
            if rect_ok { "ok" } else { "WRONG" },
            z.1
        );
        Health { ok: parent_ok && visible && rect_ok && z.0, summary }
    }
}

/// Returns true if `ours` sits below `target_above` in the same parent's child Z-order.
unsafe fn is_below_sibling(ours: HWND, target_above: HWND) -> bool {
    let mut cur = ours;
    for _ in 0..32 {
        match GetWindow(cur, GW_HWNDPREV) {
            Ok(prev) if !prev.is_invalid() => {
                if prev == target_above {
                    return true;
                }
                cur = prev;
            }
            _ => return false,
        }
    }
    false
}

/// Puts a wallpaper window back where it belongs if anything moved it, doing as little as
/// possible: nothing at all when it's already right (checked first, a few cheap calls), only
/// the z-order, size or visibility when one of those drifted, and a full re-attach only when
/// the window lost its place on the desktop (Explorer restarted, or a new desktop layout).
/// Never touches the window's styles or the webview. Returns what it did, if anything.
///
/// (The old 3-second keeper required WS_EX_LAYERED, which the window doesn't keep, so it
/// re-parented the window every 3 seconds; each time the old wallpaper flashed through.)
pub fn relayer(window: &WebviewWindow, rect: Rect) -> Result<Option<String>, String> {
    let ours = hwnd_of(window)?;
    unsafe {
        let progman = FindWindowW(w!("Progman"), PCWSTR::null()).map_err(|e| format!("no Progman: {e}"))?;
        let parent = GetParent(ours).unwrap_or_default();
        let mut did: Vec<&str> = Vec::new();

        if let Ok(defview) = FindWindowExW(Some(progman), None, w!("SHELLDLL_DefView"), PCWSTR::null()) {
            // Raised desktop (24H2+): Progman's children must run SHELLDLL_DefView, us, WorkerW.
            if parent != progman {
                attach_behind_icons(window, rect)?;
                return Ok(Some("re-attached to Progman (it had lost its place)".into()));
            }
            let prev = GetWindow(ours, GW_HWNDPREV).ok().filter(|h| !h.is_invalid());
            if prev != Some(defview) {
                // Directly behind the icons; no SWP_FRAMECHANGED or SWP_SHOWWINDOW, nothing repaints.
                SetWindowPos(ours, Some(defview), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
                    .map_err(|e| format!("couldn't re-order: {e}"))?;
                did.push("back directly behind the icons");
            }
            if !client_fits(ours, rect) {
                fit_client(ours, rect, Some(defview));
                did.push("resized so the webview covers the screen");
            }
            // A WorkerW still in front of us (Explorer put it between the icons and us): send it behind.
            let mut worker = FindWindowExW(Some(progman), None, w!("WorkerW"), PCWSTR::null()).ok();
            for _ in 0..8 {
                let Some(wk) = worker else { break };
                if !is_below_sibling(wk, ours) {
                    let _ = SetWindowPos(wk, Some(ours), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                    did.push("WorkerW sent behind us");
                }
                worker = FindWindowExW(Some(progman), Some(wk), w!("WorkerW"), PCWSTR::null()).ok();
            }
        } else {
            // Classic desktop: we live inside the WorkerW behind the icons.
            let expected = search_desktop().layer;
            if expected.is_none() || expected != Some(parent) || !IsWindowVisible(parent).as_bool() {
                attach_behind_icons(window, rect)?;
                return Ok(Some("re-attached to the wallpaper WorkerW".into()));
            }
            if !client_fits(ours, rect) {
                fit_client(ours, rect, None);
                did.push("resized so the webview covers the screen");
            }
        }
        if !IsWindowVisible(ours).as_bool() {
            let _ = ShowWindow(ours, SW_SHOWNA);
            did.push("shown again");
        }
        Ok((!did.is_empty()).then(|| did.join(", ")))
    }
}

/// Makes the desktop own a window (so it survives Win+D), then slots it in
/// directly above the icons.
pub fn own_by_desktop(window: &WebviewWindow) -> Result<(), String> {
    let ours = hwnd_of(window)?;
    let (progman, found) = desktop_windows()?;
    let owner = found.icons.unwrap_or(progman);
    unsafe {
        SetWindowLongPtrW(ours, GWLP_HWNDPARENT, owner.0 as isize);
    }
    settle_above_icons(window);
    Ok(())
}

/// Puts a window directly above the window holding the icons: under every app,
/// but never under the icons. (HWND_BOTTOM could push it below them.)
pub fn settle_above_icons(window: &WebviewWindow) {
    let Ok(ours) = hwnd_of(window) else { return };
    let Some(icons) = search_desktop().icons else { return };
    unsafe {
        // The window directly above the icons host in the z-order.
        let above = GetWindow(icons, GW_HWNDPREV).ok().filter(|h| !h.is_invalid());
        if above == Some(ours) {
            return; // already in place
        }
        // Inserting "after" P puts us right under P, so directly above the icons.
        let insert_after = above.unwrap_or(HWND_TOP);
        let _ = SetWindowPos(ours, Some(insert_after), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

/// Explorer's own "Show desktop icons" (right-click the desktop, View) is off.
/// Wallsong never overrides that choice when it shows the icons again. Read from
/// Explorer's settings rather than remembered, so it holds in the icon guard and
/// when repairing icons an older build left hidden.
fn explorer_hides_icons() -> bool {
    let mut state = SHELLSTATEA::default();
    unsafe { SHGetSetSettings(Some(&mut state), SSF_HIDEICONS, false) };
    // fHideIcons is bit 12 of SHELLSTATE's first bit field.
    let bits = state._bitfield1;
    bits & (1 << 12) != 0
}

/// The desktop's icon list view (SysListView32 "FolderView" inside SHELLDLL_DefView).
fn icon_list_view() -> Result<HWND, String> {
    let host = search_desktop().icons.ok_or("could not find the window holding the desktop icons")?;
    unsafe {
        let defview = FindWindowExW(Some(host), None, w!("SHELLDLL_DefView"), PCWSTR::null())
            .map_err(|e| format!("could not find the desktop view (SHELLDLL_DefView): {e}"))?;
        FindWindowExW(Some(defview), None, w!("SysListView32"), w!("FolderView"))
            .map_err(|e| format!("could not find the desktop icon list (FolderView): {e}"))
    }
}

/// Hides or shows the desktop icons. Cheap to call repeatedly, from any thread
/// or process: it only acts when the icons aren't already in the wanted state.
pub fn set_desktop_icons_visible(visible: bool) -> Result<(), String> {
    let list = icon_list_view()?;
    unsafe {
        let shown = IsWindowVisible(list).as_bool();
        if visible {
            // Hidden by Wallsong (this run, an earlier one, or one that was killed),
            // unless you turned the icons off in Explorer yourself.
            if !shown && !explorer_hides_icons() {
                let _ = ShowWindow(list, SW_SHOW);
            }
        } else if shown {
            let _ = ShowWindow(list, SW_HIDE);
        }
    }
    Ok(())
}

/// Asks the running Explorer to start a program, hidden, exactly as if it had
/// been opened from the desktop (Explorer's own ShellExecute, reached through
/// the desktop's automation object). The program becomes Explorer's child, not
/// Wallsong's, so it outlives anything that ends Wallsong's whole process tree:
/// End task on the Wallsong row, or cargo's job object, which `tauri dev`
/// kills on every rebuild.
fn shell_execute_from_explorer(file: &str, args: &str) -> windows::core::Result<()> {
    unsafe {
        let shell_windows: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_ALL)?;
        let mut hwnd = 0i32;
        let desktop: IDispatch =
            shell_windows.FindWindowSW(&VARIANT::from(CSIDL_DESKTOP as i32), &VARIANT::default(), SWC_DESKTOP, &mut hwnd, SWFO_NEEDDISPATCH)?;
        let browser: IShellBrowser = desktop.cast::<IServiceProvider>()?.QueryService(&SID_STopLevelBrowser)?;
        let view: IShellView = browser.QueryActiveShellView()?;
        let folder: IShellFolderViewDual = view.GetItemObject::<IDispatch>(SVGIO_BACKGROUND)?.cast()?;
        let shell: IShellDispatch2 = folder.Application()?.cast()?;
        shell.ShellExecute(&BSTR::from(file), &VARIANT::from(args), &VARIANT::from(""), &VARIANT::from(""), &VARIANT::from(SW_HIDE.0))
    }
}

/// `shell_execute_from_explorer` on a short-lived thread of its own, so COM
/// is set up there and never touches the caller's thread.
pub fn launch_through_explorer(file: String, args: String) -> Result<(), String> {
    std::thread::spawn(move || {
        let com = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        let result = shell_execute_from_explorer(&file, &args).map_err(|e| e.to_string());
        if com {
            unsafe { CoUninitialize() };
        }
        result
    })
    .join()
    .map_err(|_| "the launcher thread panicked".to_string())?
}

unsafe extern "system" fn collect_titled(top: HWND, lparam: LPARAM) -> BOOL {
    let (needle, out) = &mut *(lparam.0 as *mut (String, Vec<String>));
    if !IsWindowVisible(top).as_bool() {
        return BOOL(1);
    }
    let mut buf = [0u16; 512];
    let len = GetWindowTextW(top, &mut buf);
    if len <= 0 || !String::from_utf16_lossy(&buf[..len as usize]).to_lowercase().contains(needle.as_str()) {
        return BOOL(1);
    }
    if let Some(exe) = exe_stem_of(top) {
        // Firefox's media sessions carry its app id, not its exe name.
        let keys: &[&str] = match exe.as_str() {
            "firefox" => &["firefox", "308046b0af4a39cb"],
            "chrome" => &["chrome"],
            "msedge" => &["msedge"],
            "brave" => &["brave"],
            "opera" => &["opera"],
            "vivaldi" => &["vivaldi"],
            _ => &[],
        };
        out.extend(keys.iter().map(|k| k.to_string()));
    }
    BOOL(1)
}

/// Browsers with a window whose title names `site` (e.g. "spotify"), as the lowercase keys
/// their media sessions carry ("chrome", "msedge", "brave", "firefox"...).
pub fn browsers_showing(site: &str) -> Vec<String> {
    let mut state = (site.to_lowercase(), Vec::<String>::new());
    unsafe {
        let _ = EnumWindows(Some(collect_titled), LPARAM(&mut state as *mut _ as isize));
    }
    state.1
}

unsafe fn exe_stem_of(top: HWND) -> Option<String> {
    let mut pid = 0u32;
    GetWindowThreadProcessId(top, Some(&mut pid));
    let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
    let mut path = [0u16; 512];
    let mut size = path.len() as u32;
    let ok = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut size).is_ok();
    let _ = CloseHandle(process);
    ok.then(|| {
        let exe = String::from_utf16_lossy(&path[..size as usize]).to_lowercase();
        exe.rsplit('\\').next().unwrap_or_default().trim_end_matches(".exe").to_string()
    })
}

unsafe extern "system" fn find_app_window(top: HWND, lparam: LPARAM) -> BOOL {
    let (stems, found) = &mut *(lparam.0 as *mut (Vec<String>, bool));
    if IsWindowVisible(top).as_bool() && exe_stem_of(top).map_or(false, |s| stems.contains(&s)) {
        *found = true;
        return BOOL(0);
    }
    BOOL(1)
}

/// An app with one of these exe names (lowercase, without ".exe") has a window open.
pub fn app_running(exe_stems: &[&str]) -> bool {
    let mut state = (exe_stems.iter().map(|s| s.to_string()).collect::<Vec<_>>(), false);
    unsafe {
        let _ = EnumWindows(Some(find_app_window), LPARAM(&mut state as *mut _ as isize));
    }
    state.1
}

/// A link scheme ("spotify") an installed app answers to.
pub fn protocol_registered(scheme: &str) -> bool {
    use windows::Win32::System::Registry::{RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CLASSES_ROOT, KEY_READ};
    unsafe {
        let mut key = HKEY::default();
        let ok = RegOpenKeyExW(HKEY_CLASSES_ROOT, &windows::core::HSTRING::from(scheme), None, KEY_READ, &mut key).is_ok();
        if ok {
            let _ = RegCloseKey(key);
        }
        ok
    }
}

/// The app id (for shell:AppsFolder) of an installed Store app whose package name starts with `prefix`.
pub fn store_app_id(prefix: &str) -> Option<String> {
    use windows::Win32::System::Registry::{RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_READ};
    unsafe {
        let mut key = HKEY::default();
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!("Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages"),
            None,
            KEY_READ,
            &mut key,
        )
        .ok()
        .ok()?;
        let mut found = None;
        for i in 0..4096u32 {
            let mut name = [0u16; 256];
            let mut len = name.len() as u32;
            if RegEnumKeyExW(key, i, Some(PWSTR(name.as_mut_ptr())), &mut len, None, None, None, None).is_err() {
                break;
            }
            // "Name_Version_Arch__PublisherId" -> family name "Name_PublisherId".
            let full = String::from_utf16_lossy(&name[..len as usize]);
            if full.starts_with(prefix) {
                let package = full.split('_').next().unwrap_or_default();
                let publisher = full.rsplit("__").next().unwrap_or_default();
                found = Some(format!("{package}_{publisher}!App"));
                break;
            }
        }
        let _ = RegCloseKey(key);
        found
    }
}

/// Opens a file, folder, link or app the way double-clicking it would.
pub fn shell_open(target: &str) -> Result<(), String> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let result = unsafe { ShellExecuteW(None, w!("open"), &windows::core::HSTRING::from(target), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
    if result.0 as isize > 32 {
        Ok(())
    } else {
        Err(format!("Windows couldn't open {target} ({})", result.0 as isize))
    }
}

/// Mouse position in physical screen pixels.
pub fn cursor() -> Option<(i32, i32)> {
    let mut p = POINT::default();
    unsafe { GetCursorPos(&mut p).ok()? };
    Some((p.x, p.y))
}

/// Resets Windows' idle timer so the screen doesn't sleep. Call every few seconds.
pub fn keep_awake_tick() {
    unsafe {
        SetThreadExecutionState(ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED);
    }
}

fn window_class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    if len > 0 {
        String::from_utf16_lossy(&buf[..len as usize])
    } else {
        String::new()
    }
}

/// A click at (x, y) (physical screen pixels) landed on the bare desktop: the wallpaper, not an
/// app, the taskbar or a desktop icon. `ours` are Wallsong's own click-through windows (the
/// wallpaper and the control layer): the caller has already checked the point isn't on a control.
pub fn empty_desktop_at(x: i32, y: i32, ours: &[&WebviewWindow]) -> bool {
    unsafe {
        let hit = WindowFromPoint(POINT { x, y });
        if hit.is_invalid() {
            return false;
        }
        let root = GetAncestor(hit, GA_ROOT);
        let class = window_class_name(root);
        let desktop = class == "Progman" || (class == "WorkerW" && is_desktop_window(root)) || ours.iter().any(|w| hwnd_of(w).ok() == Some(root));
        if !desktop {
            return false;
        }
        // Icons hidden (shelf, Dock), or no icon list at all: the whole desktop is bare.
        let Ok(list) = icon_list_view() else { return true };
        if !IsWindowVisible(list).as_bool() {
            return true;
        }
        let mut p = POINT { x, y };
        let _ = ScreenToClient(list, &mut p);
        // If the icons can't be read, assume an icon (a double-click on one opens it; nothing else should happen).
        !crate::icon_layout::icon_at(p.x, p.y).unwrap_or(true)
    }
}

/// True if `hwnd` is the Windows desktop shell or taskbar (Progman, Explorer's WorkerW,
/// or taskbar/tray windows), checked without sending messages or enumerating all top-level windows.
fn is_desktop_window(hwnd: HWND) -> bool {
    let class = window_class_name(hwnd);
    if matches!(
        class.as_str(),
        "Progman" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "NotifyIconOverflowWindow"
    ) {
        return true;
    }
    if class != "WorkerW" {
        return false;
    }
    unsafe {
        if FindWindowExW(Some(hwnd), None, w!("SHELLDLL_DefView"), PCWSTR::null()).is_ok() {
            return true;
        }
        if let Ok(progman) = FindWindowW(w!("Progman"), PCWSTR::null()) {
            let mut fg_pid = 0u32;
            let mut prog_pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut fg_pid));
            GetWindowThreadProcessId(progman, Some(&mut prog_pid));
            if fg_pid != 0 && fg_pid == prog_pid {
                return true;
            }
        }
    }
    false
}

/// Returns true if the wallpaper monitor is covered by an exclusive fullscreen 3D app
/// or by a non-cloaked foreground window that covers the whole monitor or its work area
/// (e.g. a maximised browser), excluding the desktop, taskbar, and Wallsong windows.
pub fn is_monitor_covered(mon: Rect) -> bool {
    unsafe {
        // 1. Check SHQueryUserNotificationState for exclusive fullscreen 3D games only
        //    (avoid QUNS_BUSY, which triggers on other-monitor fullscreen and snipping/shell states).
        if let Ok(state) = SHQueryUserNotificationState() {
            if state == QUNS_RUNNING_D3D_FULL_SCREEN {
                return true;
            }
        }

        // 2. Check foreground window
        let fg = GetForegroundWindow();
        if fg.is_invalid() || !IsWindowVisible(fg).as_bool() || IsIconic(fg).as_bool() {
            return false;
        }

        // Ignore cloaked Windows 11 UWP/shell windows that report visible while hidden.
        let mut cloaked: u32 = 0;
        let _ = DwmGetWindowAttribute(
            fg,
            DWMWA_CLOAKED,
            &mut cloaked as *mut _ as *mut c_void,
            std::mem::size_of::<u32>() as u32,
        );
        if cloaked != 0 {
            return false;
        }

        // Check if foreground window belongs to Wallsong
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, Some(&mut pid));
        if pid == std::process::id() {
            return false;
        }

        // Check if it's the desktop itself
        if is_desktop_window(fg) {
            return false;
        }

        let mon_win_rect = RECT {
            left: mon.x,
            top: mon.y,
            right: mon.x + mon.width,
            bottom: mon.y + mon.height,
        };
        let wall_mon = MonitorFromRect(&mon_win_rect, MONITOR_DEFAULTTOPRIMARY);
        let fg_mon = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);

        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        let has_work = GetMonitorInfoW(wall_mon, &mut mi).as_bool();

        // Check whether the window covers the full monitor rect or maximised work area on the wallpaper monitor
        let mut rect = RECT::default();
        if GetWindowRect(fg, &mut rect).is_ok() {
            let covers_full = rect.left <= mon.x
                && rect.top <= mon.y
                && rect.right >= mon.x + mon.width
                && rect.bottom >= mon.y + mon.height;
            if covers_full {
                return true;
            }
            if has_work && fg_mon == wall_mon {
                if IsZoomed(fg).as_bool() {
                    return true;
                }
                let work = mi.rcWork;
                let covers_work = rect.left <= work.left + 2
                    && rect.top <= work.top + 2
                    && rect.right >= work.right - 2
                    && rect.bottom >= work.bottom - 2;
                if covers_work {
                    return true;
                }
            }
        }

        false
    }
}

#[cfg(test)]
mod tests {
    /// Touches the real desktop: run by hand with `cargo test --lib explorer -- --ignored`.
    #[test]
    #[ignore = "asks the running Explorer to start a program"]
    fn explorer_starts_a_program() {
        let result = super::launch_through_explorer(r"C:\Windows\System32\timeout.exe".into(), "/t 4 /nobreak".into());
        println!("launch_through_explorer: {result:?}");
        assert!(result.is_ok());
    }
}
