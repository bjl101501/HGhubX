//! Custom danmaku server client (DanDanPlay Open API v2 + XML/DPlayer + source native).

mod client;
mod parser;

use client::{build_api_url, danmaku_http_request, normalize_server_base};
use parser::{parse_danmaku_payload, parse_inline_danmaku_items};
pub use parser::DanmakuFetchResult;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Instant;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanmakuServerTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanmakuAnimeOption {
    pub anime_id: String,
    pub anime_title: String,
    pub episode_count: usize,
    pub type_description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanmakuEpisodeOption {
    pub episode_id: String,
    pub episode_title: String,
    pub episode_number: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanmakuMatchResult {
    pub matched: bool,
    pub anime_id: Option<String>,
    pub anime_title: Option<String>,
    pub episode_id: Option<String>,
    pub episode_title: Option<String>,
    pub episodes: Vec<DanmakuEpisodeOption>,
}

fn value_id_string(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn extract_date_token(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut run = 0usize;
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        if b.is_ascii_digit() {
            if run == 0 {
                start = i;
            }
            run += 1;
            if run == 8 {
                let end_ok = i + 1 >= bytes.len() || !bytes[i + 1].is_ascii_digit();
                if end_ok && (&raw[start..start + 2] == "20" || &raw[start..start + 2] == "19") {
                    return Some(raw[start..start + 8].to_string());
                }
            }
        } else {
            run = 0;
        }
    }
    None
}

fn clean_title_for_match(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    for (open, close) in [('[', ']'), ('(', ')'), ('（', '）'), ('【', '】')] {
        let mut out = String::with_capacity(s.len());
        let mut chars = s.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == open {
                let mut inner = String::new();
                let mut closed = false;
                for c in chars.by_ref() {
                    if c == close {
                        closed = true;
                        break;
                    }
                    inner.push(c);
                }
                if !closed {
                    out.push(open);
                    out.push_str(&inner);
                    continue;
                }
                let low = inner.to_ascii_lowercase();
                let noise = low.contains("完结")
                    || low.contains("完結")
                    || low.contains("更新")
                    || low.contains("全集")
                    || low.contains("国语")
                    || low.contains("粤语")
                    || low.contains("中字")
                    || low.contains("双语")
                    || low.contains("高清")
                    || low.contains("蓝光")
                    || low.contains("1080")
                    || low.contains("720")
                    || low.contains("4k")
                    || low.contains("hdr")
                    || low.contains("bd")
                    || low.contains("hd")
                    || low.contains("ts")
                    || low.contains("tc");
                if !noise && !inner.trim().is_empty() {
                    out.push(' ');
                    out.push_str(inner.trim());
                }
            } else {
                out.push(ch);
            }
        }
        s = out;
    }
    let noise_words = [
        "1080P", "1080p", "720P", "720p", "2160P", "2160p", "4K", "4k", "HDR", "BD", "HD",
        "WEB-DL", "WEBRip", "BluRay", "国语中字", "粤语中字", "中文字幕",
    ];
    for word in noise_words {
        s = s.replace(word, " ");
    }
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn build_match_filename(
    title: &str,
    episode: Option<u32>,
    episode_title: Option<&str>,
    total_episodes: Option<u32>,
) -> String {
    let cleaned = clean_title_for_match(title);
    let base = if cleaned.is_empty() {
        title.trim().to_string()
    } else {
        cleaned
    };
    if total_episodes == Some(1) {
        return base;
    }
    if let Some(ep_title) = episode_title {
        if let Some(date) = extract_date_token(ep_title) {
            return format!("{base} {date}");
        }
    }
    match episode {
        Some(ep) if ep > 0 => format!("{base} E{ep:02}"),
        _ => base,
    }
}

fn parse_episode_number_hint(title: &str) -> Option<u32> {
    let lower = title.to_ascii_lowercase();
    for marker in ["第", "ep", "e"] {
        if let Some(pos) = lower.find(marker) {
            let tail = &lower[pos + marker.len()..];
            let digits: String = tail
                .trim_start()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if let Ok(n) = digits.parse::<u32>() {
                if n > 0 && n < 10_000 {
                    return Some(n);
                }
            }
        }
    }
    None
}

fn parse_episodes_from_bangumi(raw: &str) -> Vec<DanmakuEpisodeOption> {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let arr = val
        .get("bangumi")
        .and_then(|b| b.get("episodes"))
        .or_else(|| val.get("episodes"))
        .and_then(Value::as_array);
    let Some(list) = arr else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(list.len());
    for (idx, item) in list.iter().enumerate() {
        let Some(episode_id) = value_id_string(item.get("episodeId").or_else(|| item.get("id")))
        else {
            continue;
        };
        let episode_title = item
            .get("episodeTitle")
            .or_else(|| item.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let episode_number = item
            .get("episodeNumber")
            .and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse::<u64>().ok()))
            .map(|n| n as u32)
            .or_else(|| parse_episode_number_hint(&episode_title))
            .or(Some((idx + 1) as u32));
        out.push(DanmakuEpisodeOption {
            episode_id,
            episode_title,
            episode_number,
        });
    }
    out
}

fn parse_animes_from_search(raw: &str) -> Vec<DanmakuAnimeOption> {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let Some(list) = val.get("animes").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        let Some(anime_id) = value_id_string(item.get("animeId").or_else(|| item.get("id"))) else {
            continue;
        };
        let anime_title = item
            .get("animeTitle")
            .or_else(|| item.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if anime_title.is_empty() {
            continue;
        }
        let episode_count = item
            .get("episodeCount")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .or_else(|| item.get("episodes").and_then(Value::as_array).map(Vec::len))
            .unwrap_or(0);
        let type_description = item
            .get("typeDescription")
            .or_else(|| item.get("type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        out.push(DanmakuAnimeOption {
            anime_id,
            anime_title,
            episode_count,
            type_description,
        });
    }
    out
}

fn pick_best_episode<'a>(
    episodes: &'a [DanmakuEpisodeOption],
    target_ep: Option<u32>,
    target_ep_title: Option<&str>,
) -> Option<&'a DanmakuEpisodeOption> {
    if episodes.is_empty() {
        return None;
    }
    if let Some(ep_title) = target_ep_title {
        if let Some(date) = extract_date_token(ep_title) {
            let formatted = format!("{}-{}-{}", &date[0..4], &date[4..6], &date[6..8]);
            if let Some(found) = episodes
                .iter()
                .find(|e| e.episode_title.contains(&date) || e.episode_title.contains(&formatted))
            {
                return Some(found);
            }
        }
    }
    if let Some(ep) = target_ep {
        if let Some(found) = episodes.iter().find(|e| e.episode_number == Some(ep)) {
            return Some(found);
        }
        if ep > 0 && (ep as usize) <= episodes.len() {
            return Some(&episodes[(ep - 1) as usize]);
        }
    }
    episodes.first()
}

fn encode_query_component(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

fn validate_path_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':'))
    {
        return Err(crate::i18n_err::key("error.danmakuInvalidId"));
    }
    Ok(trimmed.to_string())
}

async fn fetch_bangumi_episodes_internal(
    base: &url::Url,
    anime_id: &str,
    allow_local_http: bool,
) -> Result<Vec<DanmakuEpisodeOption>, String> {
    let safe_id = validate_path_id(anime_id)?;
    let url = build_api_url(base, &format!("api/v2/bangumi/{safe_id}"))?;
    let (status, text) = danmaku_http_request("GET", url.as_str(), None, None, allow_local_http).await?;
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.danmakuHttpStatus", status));
    }
    Ok(parse_episodes_from_bangumi(&text))
}

#[tauri::command]
pub async fn danmaku_test_server(
    server_url: String,
    token: Option<String>,
    allow_local_http: Option<bool>,
) -> Result<DanmakuServerTestResult, String> {
    let allow_local = allow_local_http.unwrap_or(false);
    let base = normalize_server_base(&server_url, token.as_deref(), allow_local)?;
    let mut url = build_api_url(&base, "api/v2/search/anime")?;
    url.set_query(Some("keyword=test"));
    let started = Instant::now();
    let (status, text) = match danmaku_http_request("GET", url.as_str(), None, None, allow_local).await {
        Ok(res) => res,
        Err(err) => {
            return Ok(DanmakuServerTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                message: Some(err),
            });
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    if !(200..300).contains(&status) {
        return Ok(DanmakuServerTestResult {
            ok: false,
            latency_ms,
            message: Some(crate::i18n_err::fmt1("error.danmakuHttpStatus", status)),
        });
    }
    let valid_json = serde_json::from_str::<Value>(&text)
        .ok()
        .is_some_and(|v| v.is_object() && (v.get("animes").is_some() || v.get("success").is_some()));
    if !valid_json {
        return Ok(DanmakuServerTestResult {
            ok: false,
            latency_ms,
            message: Some(crate::i18n_err::key("error.danmakuInvalidResponse")),
        });
    }
    Ok(DanmakuServerTestResult {
        ok: true,
        latency_ms,
        message: None,
    })
}

#[tauri::command]
pub async fn danmaku_search(
    server_url: String,
    token: Option<String>,
    allow_local_http: Option<bool>,
    keyword: String,
) -> Result<Vec<DanmakuAnimeOption>, String> {
    let kw = keyword.trim();
    if kw.is_empty() {
        return Ok(Vec::new());
    }
    let allow_local = allow_local_http.unwrap_or(false);
    let base = normalize_server_base(&server_url, token.as_deref(), allow_local)?;
    let mut url = build_api_url(&base, "api/v2/search/anime")?;
    url.set_query(Some(&format!("keyword={}", encode_query_component(kw))));
    let (status, text) = danmaku_http_request("GET", url.as_str(), None, None, allow_local).await?;
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.danmakuHttpStatus", status));
    }
    Ok(parse_animes_from_search(&text))
}

#[tauri::command]
pub async fn danmaku_bangumi(
    server_url: String,
    token: Option<String>,
    allow_local_http: Option<bool>,
    anime_id: String,
) -> Result<Vec<DanmakuEpisodeOption>, String> {
    let allow_local = allow_local_http.unwrap_or(false);
    let base = normalize_server_base(&server_url, token.as_deref(), allow_local)?;
    fetch_bangumi_episodes_internal(&base, &anime_id, allow_local).await
}

#[tauri::command]
pub async fn danmaku_match(
    server_url: String,
    token: Option<String>,
    allow_local_http: Option<bool>,
    title: String,
    episode: Option<u32>,
    episode_title: Option<String>,
    total_episodes: Option<u32>,
) -> Result<DanmakuMatchResult, String> {
    let allow_local = allow_local_http.unwrap_or(false);
    let base = normalize_server_base(&server_url, token.as_deref(), allow_local)?;
    let file_name = build_match_filename(
        &title,
        episode,
        episode_title.as_deref(),
        total_episodes,
    );
    if file_name.trim().is_empty() {
        return Ok(DanmakuMatchResult {
            matched: false,
            anime_id: None,
            anime_title: None,
            episode_id: None,
            episode_title: None,
            episodes: Vec::new(),
        });
    }

    let match_url = build_api_url(&base, "api/v2/match")?;
    let payload = json!({ "fileName": file_name }).to_string();
    let match_resp = danmaku_http_request(
        "POST",
        match_url.as_str(),
        Some(payload.as_bytes()),
        None,
        allow_local,
    )
    .await;

    if let Ok((status, text)) = match_resp {
        if (200..300).contains(&status) {
            if let Ok(val) = serde_json::from_str::<Value>(&text) {
                if let Some(first) = val
                    .get("matches")
                    .and_then(Value::as_array)
                    .and_then(|arr| arr.first())
                {
                    let anime_id = value_id_string(first.get("animeId"));
                    let anime_title = first
                        .get("animeTitle")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let episode_id = value_id_string(first.get("episodeId"));
                    let episode_title_matched = first
                        .get("episodeTitle")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    if episode_id.is_some() {
                        return Ok(DanmakuMatchResult {
                            matched: true,
                            anime_id,
                            anime_title,
                            episode_id,
                            episode_title: episode_title_matched,
                            episodes: Vec::new(),
                        });
                    }
                }
            }
        } else if status != 404 && status != 405 {
            return Err(crate::i18n_err::fmt1("error.danmakuHttpStatus", status));
        }
    }

    // Fallback: GET /api/v2/search/anime -> top candidate -> GET /api/v2/bangumi/:id
    let clean_kw = clean_title_for_match(&title);
    let kw = if clean_kw.is_empty() {
        title.trim()
    } else {
        clean_kw.as_str()
    };
    let mut search_url = build_api_url(&base, "api/v2/search/anime")?;
    search_url.set_query(Some(&format!("keyword={}", encode_query_component(kw))));
    let (status, text) =
        danmaku_http_request("GET", search_url.as_str(), None, None, allow_local).await?;
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.danmakuHttpStatus", status));
    }
    let animes = parse_animes_from_search(&text);
    let Some(first) = animes.first() else {
        return Ok(DanmakuMatchResult {
            matched: false,
            anime_id: None,
            anime_title: None,
            episode_id: None,
            episode_title: None,
            episodes: Vec::new(),
        });
    };
    let episodes = fetch_bangumi_episodes_internal(&base, &first.anime_id, allow_local)
        .await
        .unwrap_or_default();
    let picked = pick_best_episode(&episodes, episode, episode_title.as_deref());
    Ok(DanmakuMatchResult {
        matched: picked.is_some(),
        anime_id: Some(first.anime_id.clone()),
        anime_title: Some(first.anime_title.clone()),
        episode_id: picked.map(|e| e.episode_id.clone()),
        episode_title: picked.map(|e| e.episode_title.clone()),
        episodes,
    })
}

#[tauri::command]
pub async fn danmaku_fetch_comments(
    server_url: String,
    token: Option<String>,
    allow_local_http: Option<bool>,
    episode_id: String,
    ch_convert: Option<u8>,
) -> Result<DanmakuFetchResult, String> {
    let allow_local = allow_local_http.unwrap_or(false);
    let base = normalize_server_base(&server_url, token.as_deref(), allow_local)?;
    let safe_id = validate_path_id(&episode_id)?;
    let mut url = build_api_url(&base, &format!("api/v2/comment/{safe_id}"))?;
    let conv = ch_convert.unwrap_or(0).min(2);
    url.set_query(Some(&format!("withRelated=true&chConvert={conv}")));
    let (status, text) = danmaku_http_request("GET", url.as_str(), None, None, allow_local).await?;
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.danmakuHttpStatus", status));
    }
    tokio::task::spawn_blocking(move || parse_danmaku_payload(&text))
        .await
        .map_err(|_| crate::i18n_err::key("error.danmakuInvalidResponse"))?
}

#[tauri::command]
pub async fn danmaku_fetch_url(
    url: String,
    headers: Option<HashMap<String, String>>,
    allow_local_http: Option<bool>,
) -> Result<DanmakuFetchResult, String> {
    let allow_local = allow_local_http.unwrap_or(false);
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.danmakuInvalidServerUrl"));
    }
    let (status, text) =
        danmaku_http_request("GET", trimmed, None, headers.as_ref(), allow_local).await?;
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.danmakuHttpStatus", status));
    }
    tokio::task::spawn_blocking(move || parse_danmaku_payload(&text))
        .await
        .map_err(|_| crate::i18n_err::key("error.danmakuInvalidResponse"))?
}

#[tauri::command]
pub async fn danmaku_source_fetch(
    id: i64,
    ep: u32,
) -> Result<Option<DanmakuFetchResult>, String> {
    let supports = crate::source::store_arc()
        .active_package()
        .is_some_and(|pkg| pkg.manifest.capabilities.playback.danmaku);
    if !supports {
        return Ok(None);
    }
    let val = crate::source::commands::invoke_active(
        "danmaku",
        json!({ "id": id, "ep": ep }),
        None,
        None,
    )
    .await?;
    if val.is_null() {
        return Ok(None);
    }
    if let Some(url_str) = val.as_str() {
        let trimmed = url_str.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        return danmaku_fetch_url(trimmed.to_string(), None, Some(false))
            .await
            .map(Some);
    }
    if let Some(obj) = val.as_object() {
        if let Some(url_str) = obj.get("url").and_then(Value::as_str).map(str::trim) {
            if !url_str.is_empty() {
                let mut hdrs = HashMap::new();
                if let Some(hobj) = obj.get("headers").and_then(Value::as_object) {
                    for (k, v) in hobj {
                        if let Some(vs) = v.as_str() {
                            hdrs.insert(k.clone(), vs.to_string());
                        }
                    }
                }
                let hdr_opt = if hdrs.is_empty() { None } else { Some(hdrs) };
                return danmaku_fetch_url(url_str.to_string(), hdr_opt, Some(false))
                    .await
                    .map(Some);
            }
        }
        let parsed = parse_inline_danmaku_items(&val);
        return if parsed.items.is_empty() {
            Ok(None)
        } else {
            Ok(Some(parsed))
        };
    }
    if val.is_array() {
        let parsed = parse_inline_danmaku_items(&val);
        return if parsed.items.is_empty() {
            Ok(None)
        } else {
            Ok(Some(parsed))
        };
    }
    Ok(None)
}
