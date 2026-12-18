//! Finds a photo of a song's artist for the Poster lyric style.
//!
//! Asks Deezer's artist search (free, no key) for the artist by name, keeps
//! only an exact name match (so "Drake" never turns into "Drake Bell"), and
//! downloads its large picture as a data URL, so the frontend can cut the
//! person out of it on a canvas without any cross-origin trouble.
//!
//! Several artists ("A, B", "A & B", "A feat. B", "A x B"): the full name is
//! tried first (bands like "Simon & Garfunkel"), then the first name alone.
//! Results are cached for the session, including "no photo".

use base64::Engine;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

static CACHE: Mutex<Option<HashMap<String, Option<String>>>> = Mutex::new(None);
const CACHE_MAX: usize = 200;
/// Largest photo we accept (bytes).
const MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
struct Search {
    #[serde(default)]
    data: Vec<Artist>,
}

#[derive(Deserialize)]
struct Artist {
    name: String,
    picture_xl: Option<String>,
    picture_big: Option<String>,
    nb_fan: Option<u64>,
}

/// Public entry point: a data URL of the artist's photo, or `None`.
pub async fn find_artist_photo(artist: &str) -> Option<String> {
    let names = candidates(artist);
    if names.is_empty() {
        return None;
    }
    let key = norm(artist);
    if let Some(hit) = CACHE.lock().ok()?.as_ref().and_then(|c| c.get(&key).cloned()) {
        return hit;
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .connect_timeout(Duration::from_secs(4))
        .user_agent("Wallsong (desktop music wallpaper)")
        .build()
        .ok()?;

    let mut result: Option<String> = None;
    let mut network_trouble = false;
    for name in &names {
        match search(&client, name).await {
            Ok(Some(url)) => {
                result = download(&client, &url).await;
                if result.is_none() {
                    network_trouble = true;
                }
                break;
            }
            Ok(None) => continue,
            Err(()) => {
                network_trouble = true;
                break;
            }
        }
    }
    // Don't remember a failure that was only the network.
    if result.is_some() || !network_trouble {
        if let Ok(mut guard) = CACHE.lock() {
            let cache = guard.get_or_insert_with(HashMap::new);
            if cache.len() >= CACHE_MAX {
                cache.clear();
            }
            cache.insert(key, result.clone());
        }
    }
    result
}

/// Ok(Some(picture url)) found, Ok(None) no exact match with a real photo, Err(()) network trouble.
async fn search(client: &reqwest::Client, name: &str) -> Result<Option<String>, ()> {
    let reply = client
        .get("https://api.deezer.com/search/artist")
        .query(&[("q", name), ("limit", "10")])
        .send()
        .await
        .map_err(|_| ())?;
    if !reply.status().is_success() {
        return Err(());
    }
    let found: Search = reply.json().await.map_err(|_| ())?;
    Ok(pick(&found.data, name))
}

/// The best exact-name match that has a real photo (most fans first).
fn pick(artists: &[Artist], name: &str) -> Option<String> {
    let want = norm(name);
    artists
        .iter()
        .filter(|a| norm(&a.name) == want)
        .filter_map(|a| {
            let url = a.picture_xl.as_deref().or(a.picture_big.as_deref())?;
            real_photo(url).then(|| (a.nb_fan.unwrap_or(0), url.to_string()))
        })
        .max_by_key(|(fans, _)| *fans)
        .map(|(_, url)| url)
}

/// Deezer's stand-in for "no photo" has an empty image id: ".../images/artist//1000x1000-...".
fn real_photo(url: &str) -> bool {
    url.starts_with("https://") && !url.contains("/artist//")
}

/// Names to try, best first: the full credit, then the first artist alone.
fn candidates(artist: &str) -> Vec<String> {
    let full = artist.trim().to_string();
    if norm(&full).is_empty() {
        return Vec::new();
    }
    let mut out = vec![full.clone()];
    let lower = full.to_lowercase();
    let mut cut = full.len();
    for sep in [",", " & ", " feat. ", " feat ", " ft. ", " ft ", " featuring ", " x ", " with ", " and ", " / ", ";"] {
        if let Some(i) = lower.find(sep) {
            cut = cut.min(i);
        }
    }
    let first = full[..cut].trim().to_string();
    if !first.is_empty() && first != full {
        out.push(first);
    }
    out
}

async fn download(client: &reqwest::Client, url: &str) -> Option<String> {
    let reply = client.get(url).send().await.ok()?;
    if !reply.status().is_success() {
        return None;
    }
    let mime = reply
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|v| v.starts_with("image/"))
        .unwrap_or("image/jpeg")
        .to_string();
    let bytes = reply.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return None;
    }
    Some(format!("data:{};base64,{}", mime, base64::engine::general_purpose::STANDARD.encode(&bytes)))
}

/// Lowercase, "&" to "and", everything but letters and digits to single spaces.
fn norm(s: &str) -> String {
    let s = s.to_lowercase().replace('&', " and ");
    let mut out = String::with_capacity(s.len());
    let mut space = true;
    for c in s.chars() {
        if c.is_alphanumeric() {
            out.push(c);
            space = false;
        } else if c == '\'' || c == '\u{2019}' {
            // "don't" and "dont" should match
        } else if !space {
            out.push(' ');
            space = true;
        }
    }
    out.trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a(name: &str, pic: &str, fans: u64) -> Artist {
        Artist { name: name.into(), picture_xl: Some(pic.into()), picture_big: None, nb_fan: Some(fans) }
    }

    #[test]
    fn first_artist_after_full_name() {
        assert_eq!(candidates("Drake"), vec!["Drake"]);
        assert_eq!(candidates("Drake, Rick Ross"), vec!["Drake, Rick Ross", "Drake"]);
        assert_eq!(candidates("Simon & Garfunkel"), vec!["Simon & Garfunkel", "Simon"]);
        assert_eq!(candidates("Burna Boy feat. Ed Sheeran"), vec!["Burna Boy feat. Ed Sheeran", "Burna Boy"]);
        assert_eq!(candidates("Sauti Sol x Nviiri"), vec!["Sauti Sol x Nviiri", "Sauti Sol"]);
        assert!(candidates("   ").is_empty());
    }

    #[test]
    fn exact_name_only() {
        let list = vec![
            a("Drake Bell", "https://e-cdns-images.dzcdn.net/images/artist/aaa/1000x1000.jpg", 900_000),
            a("Drake", "https://e-cdns-images.dzcdn.net/images/artist/bbb/1000x1000.jpg", 20_000_000),
        ];
        assert_eq!(pick(&list, "drake").as_deref(), Some("https://e-cdns-images.dzcdn.net/images/artist/bbb/1000x1000.jpg"));
        assert_eq!(pick(&list, "Drake Bel"), None);
    }

    #[test]
    fn skips_missing_photos_and_prefers_fans() {
        let list = vec![
            a("Nviiri", "https://e-cdns-images.dzcdn.net/images/artist//1000x1000-000000-80-0-0.jpg", 50_000),
            a("Nviiri", "https://e-cdns-images.dzcdn.net/images/artist/ccc/1000x1000.jpg", 3_000),
            a("Nviiri", "https://e-cdns-images.dzcdn.net/images/artist/ddd/1000x1000.jpg", 40_000),
        ];
        assert_eq!(pick(&list, "nviiri").as_deref(), Some("https://e-cdns-images.dzcdn.net/images/artist/ddd/1000x1000.jpg"));
    }

    #[test]
    fn names_match_loosely() {
        assert_eq!(norm("Simon & Garfunkel"), norm("simon and garfunkel"));
        assert_eq!(norm("Guns N' Roses"), norm("Guns N Roses"));
    }
}
