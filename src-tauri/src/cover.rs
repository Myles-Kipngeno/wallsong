//! Finds a song's real cover when the media session doesn't hand one over.
//!
//! Browsers often give Windows their own logo (or nothing) instead of the
//! song's artwork. This looks the song up by title and artist, on the iTunes
//! Search API first and Deezer second (both free, no key), and returns the
//! cover as a data URL so the frontend can use it anywhere, including reading
//! its colours, without any cross-origin trouble.

use base64::Engine;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

/// Results by "artist|title" (normalised). `None` means we looked and found no
/// match, so we don't ask again this session. Network failures are not cached.
static CACHE: Mutex<Option<HashMap<String, Option<String>>>> = Mutex::new(None);
const CACHE_MAX: usize = 300;
/// Largest cover we accept (bytes).
const MAX_BYTES: usize = 3 * 1024 * 1024;
/// Covers this size (px) from iTunes.
const ITUNES_SIZE: &str = "600x600bb";

/// Song pages by the same key: one song.link page that opens the song on
/// Spotify, YouTube Music, Apple Music and the rest.
static LINKS: Mutex<Option<HashMap<String, Option<String>>>> = Mutex::new(None);

fn http() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .connect_timeout(Duration::from_secs(4))
        .user_agent("Wallsong (desktop music wallpaper)")
        .build()
        .ok()
}

fn remember(store: &Mutex<Option<HashMap<String, Option<String>>>>, key: String, value: Option<String>) {
    if let Ok(mut guard) = store.lock() {
        let cache = guard.get_or_insert_with(HashMap::new);
        if cache.len() >= CACHE_MAX {
            cache.clear();
        }
        cache.insert(key, value);
    }
}

/// Public entry point: a data URL of the cover, or `None`.
pub async fn find_cover(title: &str, artist: &str, album: Option<&str>) -> Option<String> {
    let key = format!("{}|{}", norm(artist), norm_title(title));
    if norm_title(title).is_empty() {
        return None;
    }
    if let Some(hit) = CACHE.lock().ok()?.as_ref().and_then(|c| c.get(&key).cloned()) {
        return hit;
    }

    let client = http()?;

    // Ok(Some(url)) found, Ok(None) definitely nothing, Err(()) network trouble.
    let mut definite = true;
    let mut found: Option<String> = None;
    match itunes(&client, title, artist, album).await {
        Ok(Some(url)) => found = Some(url),
        Ok(None) => {}
        Err(()) => definite = false,
    }
    if found.is_none() {
        match deezer(&client, title, artist, album).await {
            Ok(Some(url)) => found = Some(url),
            Ok(None) => {}
            Err(()) => definite = false,
        }
    }

    let data = match found {
        Some(url) => match download(&client, &url).await {
            Some(d) => Some(d),
            None => {
                definite = false;
                None
            }
        },
        None => None,
    };

    if data.is_some() || definite {
        remember(&CACHE, key, data.clone());
    }
    data
}

/// A song.link page for the song (opens it on Apple Music, Deezer, Boomplay,
/// TIDAL and more), for sharing. The page address is made from the song's
/// iTunes id (song.link/i/ID); song.link's own API is retired, its pages are
/// not. `None` if the song can't be matched or the lookup failed; the share
/// sheet then uses a YouTube search link.
pub async fn find_song_link(title: &str, artist: &str, album: Option<&str>) -> Option<String> {
    let key = format!("{}|{}", norm(artist), norm_title(title));
    if norm_title(title).is_empty() {
        return None;
    }
    if let Some(hit) = LINKS.lock().ok()?.as_ref().and_then(|c| c.get(&key).cloned()) {
        return hit;
    }
    let client = http()?;
    // Ok(None): no such song. Err: network trouble or busy, not remembered.
    let found: Result<Option<String>, ()> = async {
        let songs = itunes_songs(&client, title, artist).await?;
        Ok(best_itunes(&songs, title, artist, album).map(|s| s.track_id).filter(|id| *id > 0).map(song_page))
    }
    .await;
    match found {
        Ok(link) => {
            remember(&LINKS, key, link.clone());
            link
        }
        Err(()) => None,
    }
}

// ---------------------------------------------------------------- sources

#[derive(Deserialize)]
struct ItunesReply {
    #[serde(default)]
    results: Vec<ItunesSong>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItunesSong {
    #[serde(default)]
    track_name: String,
    #[serde(default)]
    artist_name: String,
    #[serde(default)]
    collection_name: String,
    #[serde(default)]
    artwork_url100: String,
    #[serde(default)]
    track_id: u64,
}

async fn itunes(client: &reqwest::Client, title: &str, artist: &str, album: Option<&str>) -> Result<Option<String>, ()> {
    let songs = itunes_songs(client, title, artist).await?;
    Ok(pick_itunes(&songs, title, artist, album))
}

async fn itunes_songs(client: &reqwest::Client, title: &str, artist: &str) -> Result<Vec<ItunesSong>, ()> {
    let term = format!("{} {}", first_artist(artist), clean_title(title));
    let reply = client
        .get("https://itunes.apple.com/search")
        .query(&[("term", term.as_str()), ("media", "music"), ("entity", "song"), ("limit", "15")])
        .send()
        .await
        .map_err(|_| ())?;
    if !reply.status().is_success() {
        return Err(());
    }
    let body: ItunesReply = reply.json().await.map_err(|_| ())?;
    Ok(body.results)
}

/// The search result that best matches the playing song, if any matches.
fn best_itunes<'a>(songs: &'a [ItunesSong], title: &str, artist: &str, album: Option<&str>) -> Option<&'a ItunesSong> {
    songs
        .iter()
        .filter_map(|s| score(title, artist, album, &s.track_name, &s.artist_name, &s.collection_name).map(|sc| (sc, s)))
        .max_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))
        .map(|(_, s)| s)
}

fn pick_itunes(songs: &[ItunesSong], title: &str, artist: &str, album: Option<&str>) -> Option<String> {
    let with_art: Vec<&ItunesSong> = songs.iter().filter(|s| !s.artwork_url100.is_empty()).collect();
    let best = with_art
        .iter()
        .filter_map(|s| score(title, artist, album, &s.track_name, &s.artist_name, &s.collection_name).map(|sc| (sc, *s)))
        .max_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))?;
    Some(best.1.artwork_url100.replace("100x100bb", ITUNES_SIZE))
}

/// The song.link page for an iTunes song id.
fn song_page(itunes_id: u64) -> String {
    format!("https://song.link/i/{itunes_id}")
}

#[derive(Deserialize)]
struct DeezerReply {
    #[serde(default)]
    data: Vec<DeezerSong>,
}

#[derive(Deserialize)]
struct DeezerSong {
    #[serde(default)]
    title: String,
    artist: Option<DeezerName>,
    album: Option<DeezerAlbum>,
}

#[derive(Deserialize)]
struct DeezerName {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
struct DeezerAlbum {
    #[serde(default)]
    title: String,
    #[serde(default)]
    cover_xl: String,
    #[serde(default)]
    cover_big: String,
}

async fn deezer(client: &reqwest::Client, title: &str, artist: &str, album: Option<&str>) -> Result<Option<String>, ()> {
    // The field search is the precise one, but Deezer sometimes answers it with nothing at all;
    // the plain search comes next, its results matched just as strictly by `score`.
    let strict = format!("artist:\"{}\" track:\"{}\"", first_artist(artist), clean_title(title));
    let plain = format!("{} {}", first_artist(artist), clean_title(title));
    let mut result = Ok(None);
    for q in [strict, plain] {
        match deezer_search(client, &q, title, artist, album).await {
            Ok(Some(url)) => return Ok(Some(url)),
            Ok(None) => {}
            Err(()) => result = Err(()),
        }
    }
    result
}

async fn deezer_search(client: &reqwest::Client, q: &str, title: &str, artist: &str, album: Option<&str>) -> Result<Option<String>, ()> {
    let reply = client
        .get("https://api.deezer.com/search")
        .query(&[("q", q), ("limit", "15")])
        .send()
        .await
        .map_err(|_| ())?;
    if !reply.status().is_success() {
        return Err(());
    }
    let body: DeezerReply = reply.json().await.map_err(|_| ())?;
    Ok(pick_deezer(&body.data, title, artist, album))
}

fn pick_deezer(songs: &[DeezerSong], title: &str, artist: &str, album: Option<&str>) -> Option<String> {
    let best = songs
        .iter()
        .filter_map(|s| {
            let al = s.album.as_ref()?;
            let cover = if !al.cover_xl.is_empty() { &al.cover_xl } else { &al.cover_big };
            if cover.is_empty() {
                return None;
            }
            let who = s.artist.as_ref().map(|a| a.name.as_str()).unwrap_or("");
            score(title, artist, album, &s.title, who, &al.title).map(|sc| (sc, cover.clone()))
        })
        .max_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))?;
    Some(best.1)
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

// ---------------------------------------------------------------- matching

/// How well a search result matches the playing song, or `None` if it doesn't.
/// The title must match (exactly, or one contains the other, or most words
/// shared) and at least one artist must match, unless we know no artist.
fn score(title: &str, artist: &str, album: Option<&str>, r_title: &str, r_artist: &str, r_album: &str) -> Option<f32> {
    let a = norm_title(title);
    let b = norm_title(r_title);
    if a.is_empty() || b.is_empty() {
        return None;
    }
    let t = if a == b {
        1.0
    } else if (a.contains(&b) || b.contains(&a)) && a.len().min(b.len()) >= 4 {
        0.85
    } else {
        let j = jaccard(&a, &b);
        if j >= 0.6 {
            0.6 + 0.2 * j
        } else {
            return None;
        }
    };

    let mine = artists(artist);
    let theirs = artists(r_artist);
    let art = if mine.is_empty() {
        0.5
    } else if mine.iter().any(|m| theirs.iter().any(|x| x == m || x.contains(m.as_str()) || m.contains(x.as_str()))) {
        1.0
    } else {
        return None;
    };

    let alb = match album.map(norm_title) {
        Some(al) if !al.is_empty() && al == norm_title(r_album) => 0.1,
        _ => 0.0,
    };
    // Prefer the original over karaoke and tribute versions.
    let penalty = if norm(r_title).contains("karaoke") || norm(r_artist).contains("karaoke") || norm(r_artist).contains("tribute") {
        0.3
    } else {
        0.0
    };
    Some(t * 0.65 + art * 0.35 + alb - penalty)
}

fn jaccard(a: &str, b: &str) -> f32 {
    let wa: std::collections::HashSet<&str> = a.split(' ').collect();
    let wb: std::collections::HashSet<&str> = b.split(' ').collect();
    let inter = wa.intersection(&wb).count() as f32;
    let union = wa.union(&wb).count() as f32;
    if union == 0.0 {
        0.0
    } else {
        inter / union
    }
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

/// Title without the bits that differ between services: (feat. ...), [Official Video],
/// " - Remastered 2011", "(Live)" and the like.
fn clean_title(title: &str) -> String {
    let mut t = title.to_string();
    // Drop bracketed parts that are about version or credits; keep the rest, e.g. "(Part 2)".
    let noise = ["feat", "ft.", "with ", "remaster", "live", "version", "edit", "official", "video", "audio", "lyric", "visualizer", "explicit", "clean", "mono", "stereo", "prod"];
    let mut from = 0;
    while let Some(i) = t[from..].find(['(', '[']).map(|i| from + i) {
        let close_ch = if t[i..].starts_with('(') { ')' } else { ']' };
        let Some(j) = t[i..].find(close_ch).map(|j| i + j) else { break };
        let inner = t[i + 1..j].to_lowercase();
        if noise.iter().any(|n| inner.contains(n)) {
            t.replace_range(i..=j, " ");
            from = i;
        } else {
            from = j + 1;
        }
    }
    // " - Remastered 2011", " - Live at ...", " - From the film ..."
    if let Some(i) = t.find(" - ") {
        let tail = t[i + 3..].to_lowercase();
        if ["remaster", "live", "version", "edit", "mix", "from ", "mono", "stereo"].iter().any(|n| tail.contains(n)) {
            t.truncate(i);
        }
    }
    // " feat. X" without brackets
    for marker in [" feat. ", " feat ", " ft. ", " ft "] {
        if let Some(i) = t.to_lowercase().find(marker) {
            t.truncate(i);
        }
    }
    t.trim().to_string()
}

fn norm_title(title: &str) -> String {
    norm(&clean_title(title))
}

/// Artist names from "A, B & C feat. D" style credits, normalised.
fn artists(credit: &str) -> Vec<String> {
    let mut s = credit.to_lowercase();
    for sep in [" feat. ", " feat ", " ft. ", " ft ", " featuring ", " with ", " x ", " & ", " and ", ",", ";", "/", "&"] {
        s = s.replace(sep, "|");
    }
    s.split('|').map(norm).filter(|n| !n.is_empty()).collect()
}

fn first_artist(credit: &str) -> String {
    let lower = credit.to_lowercase();
    let mut end = credit.len();
    for sep in [",", " & ", " feat", " ft.", " x ", ";", "/"] {
        if let Some(i) = lower.find(sep) {
            end = end.min(i);
        }
    }
    credit[..end].trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn it(track: &str, artist: &str, album: &str, art: &str) -> ItunesSong {
        ItunesSong { track_name: track.into(), artist_name: artist.into(), collection_name: album.into(), artwork_url100: art.into(), track_id: 7 }
    }

    #[test]
    fn cleans_titles() {
        assert_eq!(clean_title("FourFiveSeconds"), "FourFiveSeconds");
        assert_eq!(clean_title("Blinding Lights (Official Video)"), "Blinding Lights");
        assert_eq!(clean_title("Hey Jude - Remastered 2015"), "Hey Jude");
        assert_eq!(clean_title("Calm Down (with Selena Gomez)"), "Calm Down");
        assert_eq!(clean_title("Essence feat. Tems"), "Essence");
        assert_eq!(norm_title("Don't Stop Me Now"), norm_title("Dont Stop Me Now"));
        assert_eq!(norm_title("Hold On (Part 2) [Official Audio]"), "hold on part 2");
    }

    #[test]
    fn splits_artists() {
        assert_eq!(artists("Rihanna, Kanye West, Paul McCartney"), vec!["rihanna", "kanye west", "paul mccartney"]);
        assert_eq!(first_artist("Rihanna, Kanye West, Paul McCartney"), "Rihanna");
        assert_eq!(artists("Wizkid feat. Tems"), vec!["wizkid", "tems"]);
        assert_eq!(first_artist("Rema & Selena Gomez"), "Rema");
    }

    #[test]
    fn picks_the_right_itunes_result() {
        let songs = vec![
            it("FourFiveSeconds (Karaoke Version)", "Karaoke Kings", "Hits", "https://x/k/100x100bb.jpg"),
            it("FourFiveSeconds", "Rihanna, Kanye West & Paul McCartney", "FourFiveSeconds - Single", "https://x/r/100x100bb.jpg"),
            it("Four Five Seconds", "Some Cover Band", "Covers", "https://x/c/100x100bb.jpg"),
        ];
        let got = pick_itunes(&songs, "FourFiveSeconds", "Rihanna, Kanye West, Paul McCartney", None);
        assert_eq!(got.as_deref(), Some("https://x/r/600x600bb.jpg"));
    }

    #[test]
    fn rejects_wrong_artist_and_wrong_song() {
        let songs = vec![it("Halo", "Beyonce", "I Am... Sasha Fierce", "https://x/h/100x100bb.jpg")];
        assert!(pick_itunes(&songs, "Halo", "Starset", None).is_none());
        assert!(pick_itunes(&songs, "Single Ladies", "Beyonce", None).is_none());
    }

    #[test]
    fn matches_with_extra_title_noise() {
        let songs = vec![it("Calm Down", "Rema & Selena Gomez", "Calm Down - Single", "https://x/c/100x100bb.jpg")];
        assert!(pick_itunes(&songs, "Calm Down (with Selena Gomez)", "Rema", None).is_some());
    }

    #[test]
    fn deezer_fallback_parses() {
        let json = r#"{"data":[{"title":"Essence","artist":{"name":"Wizkid"},"album":{"title":"Made In Lagos","cover_xl":"https://d/xl.jpg","cover_big":"https://d/big.jpg"}}]}"#;
        let reply: DeezerReply = serde_json::from_str(json).unwrap();
        assert_eq!(pick_deezer(&reply.data, "Essence (feat. Tems)", "Wizkid, Tems", None).as_deref(), Some("https://d/xl.jpg"));
    }

    #[test]
    fn finds_the_track_id_for_the_song_page() {
        let json = r#"{"resultCount":2,"results":[{"trackId":11,"trackName":"Essence (Karaoke)","artistName":"Karaoke Hits","artworkUrl100":"a"},{"trackId":1529616592,"trackName":"Essence (feat. Tems)","artistName":"Wizkid","collectionName":"Made In Lagos","artworkUrl100":"b"}]}"#;
        let reply: ItunesReply = serde_json::from_str(json).unwrap();
        assert_eq!(best_itunes(&reply.results, "Essence", "WizKid, Tems", None).map(|s| s.track_id), Some(1529616592));
        assert!(best_itunes(&reply.results, "Essence", "Burna Boy", None).is_none());
        assert_eq!(song_page(1529616592), "https://song.link/i/1529616592");
    }

    #[test]
    fn itunes_reply_parses() {
        let json = r#"{"resultCount":1,"results":[{"wrapperType":"track","trackName":"Sweet Child O' Mine","artistName":"Guns N' Roses","collectionName":"Appetite for Destruction","artworkUrl100":"https://i/100x100bb.jpg"}]}"#;
        let reply: ItunesReply = serde_json::from_str(json).unwrap();
        assert_eq!(pick_itunes(&reply.results, "Sweet Child O' Mine", "Guns N' Roses", None).as_deref(), Some("https://i/600x600bb.jpg"));
    }
}
