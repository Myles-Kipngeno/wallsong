//! Listens for everything that can disturb the wallpaper layer on the Windows desktop.
//!
//! A hidden top-level window (broadcasts such as WM_SETTINGCHANGE and "TaskbarCreated"
//! only reach top-level windows) on its own thread receives:
//! - WM_SETTINGCHANGE (wallpaper, theme, Personalization...), with the SPI code and text
//! - "TaskbarCreated": Explorer restarted, so the desktop windows are new
//! - WM_DISPLAYCHANGE and WM_DPICHANGED: screens or scaling changed
//! - WM_POWERBROADCAST: suspend and resume
//! - WM_WTSSESSION_CHANGE: lock and unlock (WTSRegisterSessionNotification)
//! - WM_QUERYENDSESSION / WM_ENDSESSION: Windows shutting down or logging off
//!
//! Out-of-context WinEvent hooks on Explorer's process report its desktop windows
//! (Progman, WorkerW, SHELLDLL_DefView, the icon list) being created, shown, hidden,
//! re-parented or re-ordered, and the desktop becoming the foreground window
//! (Win+D / Show desktop). Everything is passed to one handler set by lib.rs.

use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};
use std::sync::OnceLock;

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::RemoteDesktop::{WTSRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION};
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, FindWindowW, GetClassNameW, GetMessageW, GetWindowThreadProcessId, RegisterClassW,
    RegisterWindowMessageW, TranslateMessage, EVENT_OBJECT_CREATE, EVENT_OBJECT_PARENTCHANGE, EVENT_OBJECT_REORDER, EVENT_SYSTEM_FOREGROUND, MSG,
    WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_DISPLAYCHANGE, WM_ENDSESSION, WM_QUERYENDSESSION, WM_SETTINGCHANGE, WNDCLASSW,
    WS_EX_TOOLWINDOW, WS_POPUP,
};

const WM_DPICHANGED: u32 = 0x02E0;
const WM_POWERBROADCAST: u32 = 0x0218;
const WM_WTSSESSION_CHANGE: u32 = 0x02B1;
const PBT_APMSUSPEND: usize = 0x4;
const PBT_APMRESUMESUSPEND: usize = 0x7;
const PBT_APMRESUMEAUTOMATIC: usize = 0x12;
const WTS_SESSION_LOCK: usize = 0x7;
const WTS_SESSION_UNLOCK: usize = 0x8;
const OBJID_WINDOW: i32 = 0;

/// Something happened that can move, hide or repaint the desktop layers.
#[derive(Debug, Clone)]
pub enum Event {
    SettingChange { spi: u32, text: String },
    ExplorerRestarted,
    DisplayChange { width: u32, height: u32 },
    DpiChanged { dpi: u32 },
    Suspend,
    Resume,
    Lock,
    Unlock,
    /// Windows is shutting down or logging off (sent synchronously: finish before returning).
    EndSession,
    /// One of Explorer's desktop windows changed (what, class, handle).
    DesktopWindow { what: &'static str, class: String, hwnd: usize },
    /// The desktop became the foreground window (Win+D, Show desktop, clicking the desktop).
    DesktopForeground { class: String },
}

type Handler = Box<dyn Fn(Event) + Send + Sync>;
static HANDLER: OnceLock<Handler> = OnceLock::new();
static TASKBAR_CREATED: AtomicU32 = AtomicU32::new(0);
static HOOK_EXPLORER: AtomicIsize = AtomicIsize::new(0);
static HOOK_PARENT: AtomicIsize = AtomicIsize::new(0);

fn emit(e: Event) {
    if let Some(h) = HANDLER.get() {
        h(e);
    }
}

fn class_of(hwnd: HWND) -> String {
    let mut buf = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..len.max(0) as usize])
}

fn is_desktop_class(class: &str) -> bool {
    matches!(class, "Progman" | "WorkerW" | "SHELLDLL_DefView" | "SysListView32")
}

unsafe extern "system" fn on_win_event(_hook: HWINEVENTHOOK, event: u32, hwnd: HWND, id_object: i32, id_child: i32, _thread: u32, _time: u32) {
    if hwnd.is_invalid() || id_object != OBJID_WINDOW || id_child != 0 {
        return;
    }
    let class = class_of(hwnd);
    if event == EVENT_SYSTEM_FOREGROUND {
        if matches!(class.as_str(), "Progman" | "WorkerW") {
            emit(Event::DesktopForeground { class });
        }
        return;
    }
    if !is_desktop_class(&class) {
        return;
    }
    let what = match event {
        0x8000 => "create",
        0x8001 => "destroy",
        0x8002 => "show",
        0x8003 => "hide",
        0x8004 => "reorder",
        0x800F => "parent change",
        _ => "other",
    };
    emit(Event::DesktopWindow { what, class, hwnd: hwnd.0 as usize });
}

/// Hooks Explorer's desktop windows (again after Explorer restarts: new process).
unsafe fn hook_explorer() {
    for slot in [&HOOK_EXPLORER, &HOOK_PARENT] {
        let old = slot.swap(0, Ordering::SeqCst);
        if old != 0 {
            let _ = UnhookWinEvent(HWINEVENTHOOK(old as *mut _));
        }
    }
    let Ok(progman) = FindWindowW(w!("Progman"), PCWSTR::null()) else { return };
    let mut pid = 0u32;
    GetWindowThreadProcessId(progman, Some(&mut pid));
    if pid == 0 {
        return;
    }
    // create, destroy, show, hide and reorder are consecutive event ids.
    let a = SetWinEventHook(EVENT_OBJECT_CREATE, EVENT_OBJECT_REORDER, None, Some(on_win_event), pid, 0, WINEVENT_OUTOFCONTEXT);
    let b = SetWinEventHook(EVENT_OBJECT_PARENTCHANGE, EVENT_OBJECT_PARENTCHANGE, None, Some(on_win_event), pid, 0, WINEVENT_OUTOFCONTEXT);
    HOOK_EXPLORER.store(a.0 as isize, Ordering::SeqCst);
    HOOK_PARENT.store(b.0 as isize, Ordering::SeqCst);
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_SETTINGCHANGE => {
            let text = if lp.0 != 0 { PCWSTR(lp.0 as *const u16).to_string().unwrap_or_default() } else { String::new() };
            emit(Event::SettingChange { spi: wp.0 as u32, text });
        }
        WM_DISPLAYCHANGE => emit(Event::DisplayChange { width: (lp.0 & 0xFFFF) as u32, height: ((lp.0 >> 16) & 0xFFFF) as u32 }),
        WM_DPICHANGED => emit(Event::DpiChanged { dpi: (wp.0 & 0xFFFF) as u32 }),
        WM_POWERBROADCAST => match wp.0 {
            PBT_APMSUSPEND => emit(Event::Suspend),
            PBT_APMRESUMESUSPEND | PBT_APMRESUMEAUTOMATIC => emit(Event::Resume),
            _ => {}
        },
        WM_WTSSESSION_CHANGE => match wp.0 {
            WTS_SESSION_LOCK => emit(Event::Lock),
            WTS_SESSION_UNLOCK => emit(Event::Unlock),
            _ => {}
        },
        WM_QUERYENDSESSION => return LRESULT(1),
        WM_ENDSESSION => {
            if wp.0 != 0 {
                emit(Event::EndSession);
            }
            return LRESULT(0);
        }
        m if m != 0 && m == TASKBAR_CREATED.load(Ordering::Relaxed) => {
            hook_explorer();
            emit(Event::ExplorerRestarted);
        }
        _ => {}
    }
    DefWindowProcW(hwnd, msg, wp, lp)
}

/// Starts the watcher thread (once). `handler` runs on that thread: keep it quick.
pub fn start(handler: impl Fn(Event) + Send + Sync + 'static) {
    if HANDLER.set(Box::new(handler)).is_err() {
        return;
    }
    std::thread::spawn(|| unsafe {
        let Ok(module) = GetModuleHandleW(None) else { return };
        let class = w!("WallsongDesktopWatch");
        let wc = WNDCLASSW { lpfnWndProc: Some(wndproc), hInstance: module.into(), lpszClassName: class, ..Default::default() };
        RegisterClassW(&wc);
        TASKBAR_CREATED.store(RegisterWindowMessageW(w!("TaskbarCreated")), Ordering::Relaxed);
        let Ok(hwnd) = CreateWindowExW(WS_EX_TOOLWINDOW, class, w!("Wallsong desktop watch"), WS_POPUP, 0, 0, 1, 1, None, None, Some(module.into()), None) else {
            crate::diag::log("desktop watch: couldn't create its window");
            return;
        };
        if let Err(e) = WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) {
            crate::diag::log(format!("desktop watch: no lock/unlock notifications: {e}"));
        }
        hook_explorer();
        // The desktop becoming the foreground window, in any process but ours.
        let _ = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(on_win_event), 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });
}
