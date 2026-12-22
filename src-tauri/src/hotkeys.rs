//! Global hotkeys and clean view's double-click (Windows).
//!
//! Ctrl+Alt+H turns clean view on or off and Ctrl+Alt+Q quits, from anywhere. They're
//! registered with RegisterHotKey on a thread of their own that waits in GetMessageW. While
//! clean view is on, the same thread also watches the mouse with a low-level hook, so a
//! double-click on the bare desktop can bring the controls back. The hook only notes the time
//! and place of each left press and posts a double to the thread; every check runs elsewhere,
//! so the mouse never waits for Wallsong. Ctrl+Alt+Space stays with the global-shortcut plugin.

use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering};
use std::time::Duration;

use windows::Win32::Foundation::{HINSTANCE, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetDoubleClickTime, RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, GetSystemMetrics, PeekMessageW, PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx, HHOOK, MSG, MSLLHOOKSTRUCT,
    PM_NOREMOVE, SM_CXDOUBLECLK, SM_CYDOUBLECLK, WH_MOUSE_LL, WM_APP, WM_HOTKEY, WM_LBUTTONDOWN, WM_QUIT,
};

pub enum Action {
    /// Ctrl+Alt+H
    CleanView,
    /// Ctrl+Alt+Q
    Quit,
    /// A double-click (physical screen pixels) while the mouse is watched; maybe on the desktop.
    DoubleClick(i32, i32),
}

const ID_CLEAN_VIEW: i32 = 1;
const ID_QUIT: i32 = 2;
/// Asks the thread to start or stop watching the mouse (see WATCH_MOUSE).
const MSG_WATCH: u32 = WM_APP + 1;
/// From the hook: a double-click at (wParam, lParam).
const MSG_DOUBLE: u32 = WM_APP + 2;

/// The hotkey thread (0 until it runs).
static THREAD: AtomicU32 = AtomicU32::new(0);
static WATCH_MOUSE: AtomicBool = AtomicBool::new(false);
/// The last left press the hook saw (time 0: none, or it already made a double).
static LAST_TIME: AtomicU32 = AtomicU32::new(0);
static LAST_X: AtomicI32 = AtomicI32::new(0);
static LAST_Y: AtomicI32 = AtomicI32::new(0);

/// Starts the thread and registers the hotkeys. Returns the ones another app already has.
pub fn start(on: impl Fn(Action) + Send + 'static) -> Vec<&'static str> {
    let (tx, rx) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new().name("wallsong-hotkeys".into()).spawn(move || unsafe {
        // Make the thread's message queue before anyone posts to it.
        let mut msg = MSG::default();
        let _ = PeekMessageW(&mut msg, None, WM_APP, WM_APP, PM_NOREMOVE);
        THREAD.store(GetCurrentThreadId(), Ordering::SeqCst);

        let mut registered = Vec::new();
        let mut taken = Vec::new();
        for (id, key, name) in [(ID_CLEAN_VIEW, 'H', "Ctrl+Alt+H"), (ID_QUIT, 'Q', "Ctrl+Alt+Q")] {
            match RegisterHotKey(None, id, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, key as u32) {
                Ok(()) => registered.push(id),
                Err(e) => {
                    log::warn!("{name} is taken by another app: {e}");
                    crate::diag::log(format!("hotkey {name} couldn't be registered: {e}"));
                    taken.push(name);
                }
            }
        }
        let _ = tx.send(taken);

        let mut hook: Option<HHOOK> = None;
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            match msg.message {
                WM_HOTKEY => match msg.wParam.0 as i32 {
                    ID_CLEAN_VIEW => on(Action::CleanView),
                    ID_QUIT => on(Action::Quit),
                    _ => {}
                },
                MSG_WATCH => {
                    let want = WATCH_MOUSE.load(Ordering::SeqCst);
                    if want && hook.is_none() {
                        LAST_TIME.store(0, Ordering::Relaxed);
                        let module = GetModuleHandleW(None).ok().map(|m| HINSTANCE(m.0));
                        match SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module, 0) {
                            Ok(h) => hook = Some(h),
                            Err(e) => log::warn!("couldn't watch for desktop double-clicks: {e}"),
                        }
                    } else if !want {
                        if let Some(h) = hook.take() {
                            let _ = UnhookWindowsHookEx(h);
                        }
                    }
                }
                MSG_DOUBLE => on(Action::DoubleClick(msg.wParam.0 as isize as i32, msg.lParam.0 as i32)),
                _ => {}
            }
        }
        // WM_QUIT (stop): let go of everything on the thread that took it.
        if let Some(h) = hook.take() {
            let _ = UnhookWindowsHookEx(h);
        }
        for id in registered {
            let _ = UnregisterHotKey(None, id);
        }
        THREAD.store(0, Ordering::SeqCst);
    });
    if let Err(e) = spawned {
        log::warn!("couldn't start the hotkey thread: {e}");
        return vec!["Ctrl+Alt+H", "Ctrl+Alt+Q"];
    }
    rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default()
}

fn post(msg: u32, wparam: WPARAM, lparam: LPARAM) {
    let thread = THREAD.load(Ordering::SeqCst);
    if thread != 0 {
        let _ = unsafe { PostThreadMessageW(thread, msg, wparam, lparam) };
    }
}

/// Watches for double-clicks (clean view on) or stops watching.
pub fn watch_double_clicks(on: bool) {
    WATCH_MOUSE.store(on, Ordering::SeqCst);
    post(MSG_WATCH, WPARAM(0), LPARAM(0));
}

/// Unregisters the hotkeys, unhooks the mouse and ends the thread (on exit).
pub fn stop() {
    post(WM_QUIT, WPARAM(0), LPARAM(0));
}

/// Runs for every mouse event in Windows while installed: only notes left presses.
unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && wparam.0 as u32 == WM_LBUTTONDOWN {
        let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
        let (x, y, time) = (info.pt.x, info.pt.y, info.time.max(1));
        let last = LAST_TIME.load(Ordering::Relaxed);
        let near = (x - LAST_X.load(Ordering::Relaxed)).abs() * 2 <= GetSystemMetrics(SM_CXDOUBLECLK)
            && (y - LAST_Y.load(Ordering::Relaxed)).abs() * 2 <= GetSystemMetrics(SM_CYDOUBLECLK);
        if last != 0 && near && time.wrapping_sub(last) <= GetDoubleClickTime() {
            LAST_TIME.store(0, Ordering::Relaxed);
            post(MSG_DOUBLE, WPARAM(x as isize as usize), LPARAM(y as isize));
        } else {
            LAST_TIME.store(time, Ordering::Relaxed);
            LAST_X.store(x, Ordering::Relaxed);
            LAST_Y.store(y, Ordering::Relaxed);
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}
