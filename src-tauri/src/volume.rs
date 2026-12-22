//! The volume control for songs playing in another app: that app's own volume in Windows'
//! mixer (its WASAPI audio sessions), so only the player gets louder or quieter.
//!
//! Windows' media session (SMTC) names the app ("Spotify.exe", "Brave", "MSEdge"...). Its
//! audio sessions are found by process: every session whose process is that app's exe is
//! changed together (a browser plays through a separate audio process, so there can be
//! several). An app with no audio session we can match falls back to the system volume,
//! and says so.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;
use windows::core::{Interface, PWSTR};
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{
    eMultimedia, eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator, ISimpleAudioVolume,
    MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};

/// What the volume control shows.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerVolume {
    /// 0..1
    pub volume: f32,
    pub muted: bool,
    /// "app": the player's own volume in the mixer. "system": the whole PC's volume.
    pub scope: &'static str,
    /// "Brave", "Spotify"... or "System volume".
    pub label: String,
}

/// Exe names (without ".exe") for a media session's app id, for the apps that play music.
fn exes_for(source: &str) -> Vec<&'static str> {
    let s = source.to_lowercase();
    let known: [(&str, &[&'static str]); 8] = [
        ("spotify", &["spotify"]),
        ("brave", &["brave"]),
        ("msedge", &["msedge"]),
        ("chrome", &["chrome"]),
        ("firefox", &["firefox"]),
        // Firefox's Windows app id.
        ("308046b0af4a39cb", &["firefox"]),
        ("opera", &["opera"]),
        ("vivaldi", &["vivaldi"]),
    ];
    known.iter().filter(|(k, _)| s.contains(k)).flat_map(|(_, exes)| exes.iter().copied()).collect()
}

static PID_EXE_CACHE: Mutex<Option<HashMap<u32, String>>> = Mutex::new(None);

/// Lower-case exe name of a process ("brave"), or None if Windows won't say.
fn process_exe(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    if let Ok(guard) = PID_EXE_CACHE.lock() {
        if let Some(cached) = guard.as_ref().and_then(|m| m.get(&pid)) {
            return if cached.is_empty() { None } else { Some(cached.clone()) };
        }
    }
    let resolved = unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok();
        let Some(handle) = handle else {
            return None;
        };
        let mut buf = [0u16; 520];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(handle);
        if ok {
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            let file = path.rsplit(['\\', '/']).next().unwrap_or(&path).to_lowercase();
            Some(file.trim_end_matches(".exe").to_string())
        } else {
            None
        }
    };
    if let Ok(mut guard) = PID_EXE_CACHE.lock() {
        let map = guard.get_or_insert_with(HashMap::new);
        if map.len() >= 128 {
            map.clear();
        }
        map.insert(pid, resolved.clone().unwrap_or_default());
    }
    resolved
}

/// Every audio output's sessions belonging to these exes (the browser may play on any device).
unsafe fn app_sessions(exes: &[&str]) -> windows::core::Result<Vec<ISimpleAudioVolume>> {
    let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
    let devices = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
    let mut found = vec![];
    for d in 0..devices.GetCount()? {
        let Ok(device) = devices.Item(d) else { continue };
        let Ok(manager) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
        let Ok(sessions) = manager.GetSessionEnumerator() else { continue };
        for i in 0..sessions.GetCount().unwrap_or(0) {
            let Ok(control) = sessions.GetSession(i) else { continue };
            let Ok(control2) = control.cast::<IAudioSessionControl2>() else { continue };
            // Multi-process sessions return a success code with no single pid; skip those.
            let pid = control2.GetProcessId().unwrap_or(0);
            let Some(exe) = process_exe(pid) else { continue };
            if exes.iter().any(|e| *e == exe) {
                if let Ok(volume) = control.cast::<ISimpleAudioVolume>() {
                    found.push(volume);
                }
            }
        }
    }
    Ok(found)
}

unsafe fn system_volume() -> windows::core::Result<IAudioEndpointVolume> {
    let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
    let device: IMMDevice = enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
    device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None)
}

/// A change to make, or None just to read.
#[derive(Clone, Copy)]
enum Change {
    Volume(f32),
    Mute(bool),
}

/// Reads (and optionally changes) the volume of the app behind `source` (a media session's
/// app id), or the system volume when that app has no audio session we can find.
unsafe fn apply(source: &str, label: &str, change: Option<Change>) -> windows::core::Result<PlayerVolume> {
    let exes = exes_for(source);
    let sessions = if exes.is_empty() { vec![] } else { app_sessions(&exes)? };
    if !sessions.is_empty() {
        for s in &sessions {
            match change {
                Some(Change::Volume(v)) => {
                    s.SetMasterVolume(v, std::ptr::null())?;
                    // Turning it up also unmutes, as in Windows' own mixer.
                    if v > 0.0 {
                        s.SetMute(false, std::ptr::null())?;
                    }
                }
                Some(Change::Mute(m)) => s.SetMute(m, std::ptr::null())?,
                None => {}
            }
        }
        let volume = sessions.iter().filter_map(|s| s.GetMasterVolume().ok()).fold(0.0f32, f32::max);
        let muted = sessions.iter().all(|s| s.GetMute().map(|m| m.as_bool()).unwrap_or(false));
        return Ok(PlayerVolume { volume, muted, scope: "app", label: label.to_string() });
    }
    let endpoint = system_volume()?;
    match change {
        Some(Change::Volume(v)) => {
            endpoint.SetMasterVolumeLevelScalar(v, std::ptr::null())?;
            if v > 0.0 {
                endpoint.SetMute(false, std::ptr::null())?;
            }
        }
        Some(Change::Mute(m)) => endpoint.SetMute(m, std::ptr::null())?,
        None => {}
    }
    Ok(PlayerVolume {
        volume: endpoint.GetMasterVolumeLevelScalar()?,
        muted: endpoint.GetMute()?.as_bool(),
        scope: "system",
        label: "System volume".into(),
    })
}

/// Runs on a blocking thread with COM set up (WASAPI is COM).
async fn run(change: Option<Change>) -> Result<PlayerVolume, String> {
    let source = crate::media::current_source();
    let label = if source.is_empty() { String::new() } else { crate::media::friendly_name(&source) };
    tauri::async_runtime::spawn_blocking(move || unsafe {
        let com = CoInitializeEx(None, COINIT_MULTITHREADED);
        let result = apply(&source, &label, change).map_err(|e| format!("couldn't reach Windows' volume mixer: {e}"));
        if com.is_ok() {
            CoUninitialize();
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

pub async fn get() -> Result<PlayerVolume, String> {
    run(None).await
}

pub async fn set(volume: f32) -> Result<PlayerVolume, String> {
    run(Some(Change::Volume(volume.clamp(0.0, 1.0)))).await
}

pub async fn set_muted(muted: bool) -> Result<PlayerVolume, String> {
    run(Some(Change::Mute(muted))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reads the real mixer for the usual players and writes the same volume back (no audible
    /// change; skipped when muted, since a volume change unmutes).
    /// cargo test --lib volume::tests::live -- --ignored --nocapture
    #[test]
    #[ignore]
    fn live_mixer_round_trip() {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            for (source, label) in [("Brave", "Brave"), ("Chrome", "Chrome"), ("MSEdge", "Edge"), ("Spotify.exe", "Spotify"), ("Unknown.App", "")] {
                match apply(source, label, None) {
                    Ok(v) => {
                        println!("{source}: {v:?}");
                        if !v.muted {
                            let again = apply(source, label, Some(Change::Volume(v.volume))).expect("set the same volume");
                            assert!((again.volume - v.volume).abs() < 0.01, "{again:?}");
                        }
                    }
                    Err(e) => println!("{source}: {e}"),
                }
            }
        }
    }

    #[test]
    fn media_app_ids_to_exes() {
        assert_eq!(exes_for("Spotify.exe"), vec!["spotify"]);
        assert_eq!(exes_for("Brave"), vec!["brave"]);
        assert_eq!(exes_for("MSEdge"), vec!["msedge"]);
        assert_eq!(exes_for("Chrome"), vec!["chrome"]);
        assert_eq!(exes_for("308046B0AF4A39CB"), vec!["firefox"]);
        assert!(exes_for("AppleInc.AppleMusicWin_nzyj5cx40ttqa!App").is_empty());
    }
}
