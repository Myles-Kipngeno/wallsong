//! Optional Spotify connection (tray: "Connect Spotify..."), so the like button can save the
//! song Spotify is playing and seeking works when Spotify's app won't take a new position
//! from Windows' media controls.
//!
//! Sign-in is OAuth with PKCE (no client secret): Wallsong opens Spotify's sign-in page in the
//! browser and listens once on http://127.0.0.1:43821/callback for the answer. You register
//! your own Spotify app and put its Client ID in wallsong.json (in Wallsong's config folder);
//! the tray item creates and opens that file when it's empty. Tokens are kept in Wallsong's
//! data folder and refreshed when they expire.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

const REDIRECT_PORT: u16 = 43821;
const REDIRECT_URI: &str = "http://127.0.0.1:43821/callback";
const SCOPES: &str = "user-read-currently-playing user-library-read user-library-modify user-modify-playback-state";
const AUTHORIZE_URL: &str = "https://accounts.spotify.com/authorize";
const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";
const API: &str = "https://api.spotify.com/v1";
/// How long the sign-in page may stay open before Wallsong stops listening.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);
/// Refresh the access token this long before Spotify says it expires.
const REFRESH_EARLY_MS: u64 = 60_000;
/// When Spotify says "too many requests" without saying for how long.
const DEFAULT_BACKOFF_S: u64 = 10;

const CONFIG_FILE: &str = "wallsong.json";
const TOKEN_FILE: &str = "spotify-token.json";

const FORBIDDEN_HELP: &str = "Spotify refused (403). In Development Mode the Spotify app's owner needs Premium, \
and your account must be added under User Management in the Spotify developer dashboard.";

#[derive(Clone, Serialize, Deserialize)]
struct Tokens {
    access_token: String,
    refresh_token: String,
    /// Unix ms when the access token stops working.
    expires_at_ms: u64,
}

struct Paths {
    config: PathBuf,
    tokens: PathBuf,
}

static PATHS: OnceLock<Paths> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();
static TOKENS: Mutex<Option<Tokens>> = Mutex::new(None);
/// Read by the media poll every half second, so kept apart from the token lock.
static CONNECTED: AtomicBool = AtomicBool::new(false);
static SIGNING_IN: AtomicBool = AtomicBool::new(false);
/// Unix ms until which Spotify asked us not to call (HTTP 429).
static BACKOFF_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
/// One refresh at a time: Spotify may replace the refresh token on each use, so two at once
/// could leave the second holding a dead one.
static REFRESHING: OnceLock<tauri::async_runtime::Mutex<()>> = OnceLock::new();

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn client() -> Result<&'static reqwest::Client, String> {
    if let Some(c) = CLIENT.get() {
        return Ok(c);
    }
    let c = reqwest::Client::builder()
        .user_agent("Wallsong")
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;
    Ok(CLIENT.get_or_init(|| c))
}

// ---------- PKCE crypto (Windows' BCrypt) ----------

fn random_bytes(n: usize) -> Result<Vec<u8>, String> {
    use windows::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
    let mut buf = vec![0u8; n];
    unsafe { BCryptGenRandom(None, &mut buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG) }
        .ok()
        .map_err(|e| format!("couldn't make a random sign-in code: {e}"))?;
    Ok(buf)
}

fn sha256(data: &[u8]) -> Result<[u8; 32], String> {
    use windows::Win32::Security::Cryptography::{BCryptHash, BCRYPT_SHA256_ALG_HANDLE};
    let mut out = [0u8; 32];
    unsafe { BCryptHash(BCRYPT_SHA256_ALG_HANDLE, None, data, &mut out) }
        .ok()
        .map_err(|e| format!("couldn't hash the sign-in code: {e}"))?;
    Ok(out)
}

/// PKCE: (verifier, S256 challenge).
fn pkce_pair() -> Result<(String, String), String> {
    let verifier = b64url(&random_bytes(64)?);
    let challenge = b64url(&sha256(verifier.as_bytes())?);
    Ok((verifier, challenge))
}

// ---------- config and token files ----------

/// Call once at startup: finds the files and loads a saved sign-in.
pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let config = app.path().app_config_dir().map(|d| d.join(CONFIG_FILE));
    let tokens = app.path().app_data_dir().map(|d| d.join(TOKEN_FILE));
    if let (Ok(config), Ok(tokens)) = (config, tokens) {
        let _ = PATHS.set(Paths { config, tokens });
    }
    let saved = PATHS
        .get()
        .and_then(|p| std::fs::read_to_string(&p.tokens).ok())
        .and_then(|t| serde_json::from_str::<Tokens>(&t).ok());
    CONNECTED.store(saved.is_some(), Ordering::Release);
    if let Ok(mut g) = TOKENS.lock() {
        *g = saved;
    }
}

/// The Client ID from wallsong.json, if you've filled it in.
fn client_id() -> Option<String> {
    let path = &PATHS.get()?.config;
    let text = std::fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    v.get("spotifyClientId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from)
}

/// wallsong.json, created with an empty Client ID if it isn't there yet.
fn ensure_config_file() -> Result<PathBuf, String> {
    let path = PATHS.get().ok_or("Wallsong's config folder is unknown")?.config.clone();
    if !path.exists() {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let empty = serde_json::to_string_pretty(&json!({ "spotifyClientId": "" })).unwrap_or_default();
        std::fs::write(&path, empty + "\n").map_err(|e| format!("couldn't create {}: {e}", path.display()))?;
    }
    Ok(path)
}

fn save_tokens(tokens: Option<Tokens>) {
    if let Some(p) = PATHS.get() {
        match &tokens {
            Some(t) => {
                if let Some(dir) = p.tokens.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                if let Ok(text) = serde_json::to_string(t) {
                    let _ = std::fs::write(&p.tokens, text);
                }
            }
            None => {
                let _ = std::fs::remove_file(&p.tokens);
            }
        }
    }
    CONNECTED.store(tokens.is_some(), Ordering::Release);
    if let Ok(mut g) = TOKENS.lock() {
        *g = tokens;
    }
}

// ---------- status, shown in the tray and the like button ----------

pub fn connected() -> bool {
    CONNECTED.load(Ordering::Acquire)
}

pub fn status() -> Value {
    json!({ "connected": connected(), "hasClientId": client_id().is_some(), "signingIn": SIGNING_IN.load(Ordering::Acquire) })
}

pub fn menu_label() -> &'static str {
    if connected() {
        "Disconnect Spotify"
    } else {
        "Connect Spotify..."
    }
}

fn status_changed(app: &AppHandle) {
    let _ = app.emit("spotify-status", status());
    if let Some(item) = app.try_state::<crate::SpotifyMenuItem>() {
        let _ = item.0.set_text(menu_label());
    }
}

/// A short message on the wallpaper, like other player notices.
fn notice(app: &AppHandle, text: &str) {
    crate::diag::log(format!("spotify: {text}"));
    let _ = app.emit("ws-cmd", json!({ "type": "notice", "text": text }));
}

pub fn disconnect(app: &AppHandle) {
    save_tokens(None);
    notice(app, "Spotify disconnected");
    status_changed(app);
}

// ---------- sign-in ----------

/// Tray "Connect Spotify...": opens Spotify's sign-in page and waits for the answer.
pub fn connect(app: &AppHandle) {
    if SIGNING_IN.swap(true, Ordering::AcqRel) {
        notice(app, "Spotify's sign-in page is already open in your browser");
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let result = sign_in(&app);
        SIGNING_IN.store(false, Ordering::Release);
        match result {
            Ok(()) => notice(&app, "Spotify connected: like and seek now work for Spotify"),
            Err(e) => notice(&app, &e),
        }
        status_changed(&app);
    });
}

fn sign_in(app: &AppHandle) -> Result<(), String> {
    let Some(client_id) = client_id() else {
        let path = ensure_config_file()?;
        let _ = crate::desktop::shell_open(&path.to_string_lossy());
        return Err(format!(
            "Put your Spotify app's Client ID in {} (just opened), save it, then choose Connect Spotify... again",
            path.display()
        ));
    };
    let (verifier, challenge) = pkce_pair()?;
    let state = b64url(&random_bytes(16)?);
    let listener = TcpListener::bind(("127.0.0.1", REDIRECT_PORT))
        .map_err(|e| format!("Couldn't listen for Spotify's answer on port {REDIRECT_PORT}: {e}"))?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let url = format!(
        "{AUTHORIZE_URL}?client_id={}&response_type=code&redirect_uri={}&code_challenge_method=S256&code_challenge={challenge}&state={state}&scope={}",
        urlencoding::encode(&client_id),
        urlencoding::encode(REDIRECT_URI),
        urlencoding::encode(SCOPES),
    );
    crate::desktop::shell_open(&url)?;
    let _ = app.emit("spotify-status", status());

    let deadline = Instant::now() + SIGN_IN_TIMEOUT;
    let code = loop {
        if Instant::now() > deadline {
            return Err("Spotify sign-in timed out; choose Connect Spotify... to try again".into());
        }
        match listener.accept() {
            Ok((stream, _)) => match answer(stream, &state) {
                Some(result) => break result?,
                None => continue,
            },
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(format!("Spotify sign-in failed: {e}")),
        }
    };
    drop(listener);

    let tokens = tauri::async_runtime::block_on(token_request(&[
        ("grant_type", "authorization_code"),
        ("code", &code),
        ("redirect_uri", REDIRECT_URI),
        ("client_id", &client_id),
        ("code_verifier", &verifier),
    ]))?;
    let refresh_token = tokens.refresh_token.clone().ok_or("Spotify didn't return a refresh token")?;
    save_tokens(Some(Tokens {
        access_token: tokens.access_token,
        refresh_token,
        expires_at_ms: now_ms() + tokens.expires_in * 1000,
    }));
    Ok(())
}

/// Reads one request to the loopback listener. None for anything that isn't the callback
/// (a browser asking for /favicon.ico), else the sign-in code or why there isn't one.
fn answer(mut stream: TcpStream, expected_state: &str) -> Option<Result<String, String>> {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut request_line = String::new();
    reader.read_line(&mut request_line).ok()?;
    // Read the headers so the browser isn't cut off mid-request.
    let mut line = String::new();
    while reader.read_line(&mut line).map(|n| n > 2).unwrap_or(false) {
        line.clear();
    }
    let target = request_line.split_whitespace().nth(1).unwrap_or("");
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != "/callback" {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return None;
    }
    let param = |name: &str| {
        query
            .split('&')
            .filter_map(|kv| kv.split_once('='))
            .find(|(k, _)| *k == name)
            .and_then(|(_, v)| urlencoding::decode(&v.replace('+', " ")).ok().map(|v| v.into_owned()))
    };
    let result = if let Some(error) = param("error") {
        Err(format!("Spotify sign-in didn't finish ({error})"))
    } else if param("state").as_deref() != Some(expected_state) {
        Err("Spotify's answer didn't match this sign-in; choose Connect Spotify... again".to_string())
    } else {
        param("code").ok_or_else(|| "Spotify's answer had no sign-in code".to_string())
    };
    let message = match &result {
        Ok(_) => "Wallsong is connected to Spotify. You can close this tab.".to_string(),
        Err(e) => e.clone(),
    };
    let body = format!(
        "<!doctype html><meta charset=utf-8><title>Wallsong</title><body style=\"font:16px system-ui;background:#111;color:#eee;display:grid;place-items:center;height:90vh\"><p>{}</p>",
        message.replace('&', "&amp;").replace('<', "&lt;")
    );
    let _ = write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    Some(result)
}

#[derive(Deserialize)]
struct TokenAnswer {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: u64,
}

async fn token_request(form: &[(&str, &str)]) -> Result<TokenAnswer, String> {
    let body = form.iter().map(|(k, v)| format!("{k}={}", urlencoding::encode(v))).collect::<Vec<_>>().join("&");
    let resp = client()?
        .post(TOKEN_URL)
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("couldn't reach Spotify: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        // {"error": "invalid_grant", "error_description": "Refresh token revoked"}: keep both, the
        // code is what access_token() looks for.
        let v = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
        let code = v.get("error").and_then(Value::as_str).unwrap_or("");
        let why = v.get("error_description").and_then(Value::as_str).unwrap_or("");
        let why = match (why.is_empty(), code.is_empty()) {
            (false, false) => format!("{why} ({code})"),
            (false, true) => why.to_string(),
            (true, false) => code.to_string(),
            (true, true) => status.to_string(),
        };
        return Err(format!("Spotify sign-in failed: {why}"));
    }
    serde_json::from_str(&text).map_err(|e| format!("Spotify's sign-in answer was unreadable: {e}"))
}

/// A working access token, refreshed first if it's about to expire (or `force`).
async fn access_token(force: bool) -> Result<String, String> {
    let current = TOKENS.lock().ok().and_then(|g| g.clone()).ok_or("Spotify isn't connected")?;
    if !force && current.expires_at_ms > now_ms() + REFRESH_EARLY_MS {
        return Ok(current.access_token);
    }
    let _guard = REFRESHING.get_or_init(|| tauri::async_runtime::Mutex::new(())).lock().await;
    // Someone else may have refreshed while we waited.
    let latest = TOKENS.lock().ok().and_then(|g| g.clone()).ok_or("Spotify isn't connected")?;
    if latest.access_token != current.access_token && latest.expires_at_ms > now_ms() + REFRESH_EARLY_MS {
        return Ok(latest.access_token);
    }
    let client_id = client_id().ok_or("wallsong.json has no Spotify Client ID")?;
    match token_request(&[("grant_type", "refresh_token"), ("refresh_token", &latest.refresh_token), ("client_id", &client_id)]).await {
        Ok(fresh) => {
            let tokens = Tokens {
                access_token: fresh.access_token.clone(),
                refresh_token: fresh.refresh_token.unwrap_or(latest.refresh_token),
                expires_at_ms: now_ms() + fresh.expires_in * 1000,
            };
            save_tokens(Some(tokens));
            Ok(fresh.access_token)
        }
        Err(e) if e.contains("invalid_grant") || e.contains("revoked") => {
            // The sign-in was withdrawn on Spotify's side: forget it.
            save_tokens(None);
            if let Some(app) = APP.get() {
                status_changed(app);
            }
            Err("Spotify signed Wallsong out; choose Connect Spotify... in the tray again".into())
        }
        Err(e) => Err(e),
    }
}

/// Calls the Web API: refreshes and retries once on 401, explains 403, backs off on 429.
async fn call(method: Method, path_and_query: &str) -> Result<(u16, Value), String> {
    let wait_ms = BACKOFF_UNTIL_MS.load(Ordering::Acquire).saturating_sub(now_ms());
    if wait_ms > 0 {
        return Err(format!("Spotify asked Wallsong to slow down; try again in {} s", wait_ms.div_ceil(1000)));
    }
    let send = |token: String| {
        let mut req = client().map(|c| c.request(method.clone(), format!("{API}{path_and_query}")).bearer_auth(token));
        if method == Method::PUT || method == Method::DELETE {
            // Spotify's front end wants a length even when there's no body.
            req = req.map(|r| r.header(reqwest::header::CONTENT_LENGTH, "0").body(Vec::<u8>::new()));
        }
        async move { req?.send().await.map_err(|e| format!("couldn't reach Spotify: {e}")) }
    };
    let mut resp = send(access_token(false).await?).await?;
    if resp.status().as_u16() == 401 {
        resp = send(access_token(true).await?).await?;
    }
    let status = resp.status().as_u16();
    let retry_after = resp
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());
    let text = resp.text().await.unwrap_or_default();
    match status {
        429 => {
            let secs = retry_after.unwrap_or(DEFAULT_BACKOFF_S).max(1);
            BACKOFF_UNTIL_MS.store(now_ms() + secs * 1000, Ordering::Release);
            Err(format!("Spotify asked Wallsong to slow down; try again in {secs} s"))
        }
        403 => Err(FORBIDDEN_HELP.into()),
        401 => Err("Spotify didn't accept Wallsong's sign-in; choose Connect Spotify... in the tray again".into()),
        s if s >= 400 => {
            let why = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v.pointer("/error/message").and_then(Value::as_str).map(String::from))
                .unwrap_or_default();
            Err(format!("Spotify said {s} {why}").trim().to_string())
        }
        s => Ok((s, serde_json::from_str(&text).unwrap_or(Value::Null))),
    }
}

// ---------- what the controls use ----------

/// Same song, roughly: the title Windows shows vs the one Spotify reports.
fn same_song(title: &str, artist: &str, sp_title: &str, sp_artists: &[String]) -> bool {
    let norm = |s: &str| {
        // Drop "(feat. ...)", "- Remastered 2011" and punctuation.
        let cut = s.find(" (").or_else(|| s.find(" - ")).or_else(|| s.find(" [")).map(|i| &s[..i]).unwrap_or(s);
        cut.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase()
    };
    let (a, b) = (norm(title), norm(sp_title));
    if a.is_empty() || b.is_empty() || !(a == b || a.starts_with(&b) || b.starts_with(&a)) {
        return false;
    }
    let artist = norm(artist);
    artist.is_empty() || sp_artists.iter().map(|x| norm(x)).any(|x| !x.is_empty() && (artist.contains(&x) || x.contains(&artist)))
}

/// The Spotify song matching what Windows says is playing, and whether it's in your library.
/// `uri` is null when Spotify is playing something else (or nothing).
pub async fn liked_now(title: &str, artist: &str) -> Result<Value, String> {
    let (status, now) = call(Method::GET, "/me/player/currently-playing").await?;
    // A browser or other app is playing: only a song Spotify is playing right now counts (not
    // one left paused there), so YouTube Music in Brave doesn't get a Spotify heart.
    let playing_in_spotify = crate::media::is_spotify(&crate::media::current_source());
    let spotify_playing = now.get("is_playing").and_then(Value::as_bool).unwrap_or(false);
    let item = if status == 204 || (!playing_in_spotify && !spotify_playing) {
        &Value::Null
    } else {
        now.get("item").unwrap_or(&Value::Null)
    };
    let uri = item.get("uri").and_then(Value::as_str).filter(|u| u.starts_with("spotify:track:"));
    let sp_title = item.get("name").and_then(Value::as_str).unwrap_or("");
    let sp_artists: Vec<String> = item
        .get("artists")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.get("name").and_then(Value::as_str).map(String::from)).collect())
        .unwrap_or_default();
    let (title, artist) = crate::meta::clean(title, artist);
    let Some(uri) = uri.filter(|_| same_song(&title, &artist, sp_title, &sp_artists)) else {
        return Ok(json!({ "uri": null, "liked": false }));
    };
    let (_, contains) = call(Method::GET, &format!("/me/library/contains?uris={}", urlencoding::encode(uri))).await?;
    let liked = contains.get(0).and_then(Value::as_bool).unwrap_or(false);
    Ok(json!({ "uri": uri, "liked": liked }))
}

/// Saves the song to your library or takes it out (PUT/DELETE /me/library; URIs in the query).
pub async fn set_liked(uri: &str, liked: bool) -> Result<(), String> {
    if !uri.starts_with("spotify:track:") {
        return Err("not a Spotify song".into());
    }
    let method = if liked { Method::PUT } else { Method::DELETE };
    call(method, &format!("/me/library?uris={}", urlencoding::encode(uri))).await.map(|_| ())
}

/// Moves Spotify's playback (whichever device is playing) to `ms`.
pub async fn seek(ms: u64) -> Result<(), String> {
    call(Method::PUT, &format!("/me/player/seek?position_ms={ms}")).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_answer() {
        let hex: String = sha256(b"abc").unwrap().iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn pkce_challenge_is_rfc7636_example() {
        // RFC 7636 appendix B.
        let challenge = b64url(&sha256(b"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk").unwrap());
        assert_eq!(challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        let (verifier, _) = pkce_pair().unwrap();
        assert!((43..=128).contains(&verifier.len()));
    }

    #[test]
    fn rough_song_match() {
        let artists = vec!["Daft Punk".to_string(), "Pharrell Williams".to_string()];
        assert!(same_song("Get Lucky", "Daft Punk", "Get Lucky (feat. Pharrell Williams)", &artists));
        assert!(same_song("Get Lucky - Radio Edit", "Daft Punk", "Get Lucky", &artists));
        assert!(!same_song("One More Time", "Daft Punk", "Get Lucky", &artists));
        assert!(!same_song("Get Lucky", "Someone Else", "Get Lucky", &artists));
    }
}
