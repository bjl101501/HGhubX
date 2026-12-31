//! [fork-ext] Source Hub integration (https://hub.zxsos.codes/).
//! Proxies catalog browsing, author API-key login, library bookmarks, inbox messages,
//! WebView site verification fallback, signed package download links, points unlock,
//! and one-click local source install/update through the app's configured proxy without
//! exposing session cookies to the renderer.

use crate::i18n_err;
use crate::source::store::InstalledSourceSummary;
use once_cell::sync::Lazy;
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT, CONTENT_TYPE, COOKIE, LOCATION, ORIGIN, REFERER,
    SET_COOKIE, USER_AGENT,
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const HUB_ORIGIN: &str = "https://hub.zxsos.codes";
const HUB_HOST: &str = "hub.zxsos.codes";
const HUB_REFERER: &str = "https://hub.zxsos.codes/";
const HUB_VERIFY_SOURCE_ID: &str = "__ext_source_hub__";
const HUB_STATE_FILE: &str = "ext_source_hub.json";
const MAX_HUB_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_DOWNLOAD_REDIRECTS: usize = 5;

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static AUTH_STATE: Lazy<Mutex<PersistedHubAuth>> =
    Lazy::new(|| Mutex::new(PersistedHubAuth::default()));

/// Flexible timestamp deserializer: accepts Unix seconds (int/float), numeric strings, or ISO strings.
fn de_opt_timestamp_secs<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: Deserializer<'de>,
{
    let val = Option::<Value>::deserialize(deserializer)?;
    Ok(match val {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                Some(if i > 10_000_000_000 { i / 1000 } else { i })
            } else {
                n.as_f64()
                    .filter(|f| f.is_finite())
                    .map(|f| if f > 10_000_000_000.0 { (f / 1000.0) as i64 } else { f as i64 })
            }
        }
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if let Ok(i) = trimmed.parse::<i64>() {
                Some(if i > 10_000_000_000 { i / 1000 } else { i })
            } else {
                None
            }
        }
        _ => None,
    })
}

fn de_timestamp_secs<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(de_opt_timestamp_secs(deserializer)?.unwrap_or(0))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedHubAuth {
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default)]
    cookie: Option<String>,
    #[serde(default)]
    author_id: Option<String>,
    #[serde(default)]
    user_agent: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubAuthor {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub nickname: String,
    #[serde(default, deserialize_with = "de_opt_timestamp_secs")]
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubSavedEntry {
    #[serde(default)]
    pub slug: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub revision: u64,
    #[serde(default, deserialize_with = "de_timestamp_secs")]
    pub at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubFollowEntry {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub nickname: String,
    #[serde(default, deserialize_with = "de_opt_timestamp_secs")]
    pub at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubLibrary {
    #[serde(default)]
    pub author_id: String,
    #[serde(default)]
    pub saved: Vec<SourceHubSavedEntry>,
    #[serde(default)]
    pub following: Vec<SourceHubFollowEntry>,
    #[serde(default)]
    pub excluded: Vec<String>,
    #[serde(default)]
    pub cart: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubStatus {
    #[serde(default)]
    pub authed: bool,
    #[serde(default)]
    pub is_admin: bool,
    #[serde(default)]
    pub channel_frozen: bool,
    #[serde(default)]
    pub telegram_bound: bool,
    #[serde(default)]
    pub telegram_suffix: Option<String>,
    #[serde(default, deserialize_with = "de_opt_timestamp_secs")]
    pub channel_verified_at: Option<i64>,
    #[serde(default)]
    pub points: i64,
    #[serde(default)]
    pub checkin_days: u64,
    #[serde(default)]
    pub checkin_streak: u64,
    #[serde(default)]
    pub author: Option<SourceHubAuthor>,
    #[serde(default)]
    pub unlocked_slugs: Vec<String>,
    #[serde(default)]
    pub library: Option<SourceHubLibrary>,
    #[serde(default)]
    pub has_saved_key: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubCapabilities {
    #[serde(default)]
    pub home: bool,
    #[serde(default)]
    pub search: bool,
    #[serde(default)]
    pub categories: bool,
    #[serde(default)]
    pub rankings: bool,
    #[serde(default)]
    pub authors: bool,
    #[serde(default)]
    pub posts: bool,
    #[serde(default)]
    pub account: bool,
    #[serde(default)]
    pub lines: bool,
    #[serde(default)]
    pub hls: bool,
    #[serde(default)]
    pub mp4: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubCoowner {
    #[serde(default)]
    pub author_id: String,
    #[serde(default)]
    pub nickname: String,
    #[serde(default, deserialize_with = "de_opt_timestamp_secs")]
    pub joined_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubItem {
    #[serde(default)]
    pub slug: String,
    #[serde(default)]
    pub base_manifest_id: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub group_name: Option<String>,
    #[serde(default)]
    pub is_group_pinned: bool,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub topics: Vec<String>,
    #[serde(default)]
    pub author_note: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub author_id: Option<String>,
    #[serde(default)]
    pub author_nickname: Option<String>,
    #[serde(default)]
    pub coowners: Vec<SourceHubCoowner>,
    #[serde(default)]
    pub network_mode: Option<String>,
    #[serde(default)]
    pub origins: Vec<String>,
    #[serde(default)]
    pub capabilities: SourceHubCapabilities,
    #[serde(default)]
    pub signature_status: Option<String>,
    #[serde(default)]
    pub signature_fingerprint: Option<String>,
    #[serde(default)]
    pub raw_bytes: u64,
    #[serde(default)]
    pub original_raw_bytes: u64,
    #[serde(default)]
    pub code_minified: bool,
    #[serde(default)]
    pub import_count: u64,
    #[serde(default)]
    pub like_count: u64,
    #[serde(default)]
    pub unavailable_count: u64,
    #[serde(default)]
    pub comment_count: u64,
    #[serde(default)]
    pub recent_unavailable_7d: u64,
    #[serde(default)]
    pub recent_likes_7d: u64,
    #[serde(default)]
    pub health_warning: bool,
    #[serde(default)]
    pub is_featured: bool,
    #[serde(default)]
    pub is_adult: bool,
    #[serde(default)]
    pub update_count: u64,
    #[serde(default, deserialize_with = "de_opt_timestamp_secs")]
    pub content_updated_at: Option<i64>,
    #[serde(default, deserialize_with = "de_opt_timestamp_secs")]
    pub created_at: Option<i64>,
    #[serde(default, deserialize_with = "de_opt_timestamp_secs")]
    pub updated_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubCatalogResponse {
    #[serde(default)]
    pub items: Vec<SourceHubItem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubInboxItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub announcement: Option<String>,
    #[serde(default, deserialize_with = "de_timestamp_secs")]
    pub time: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubInboxResponse {
    #[serde(default)]
    pub author_id: String,
    #[serde(default)]
    pub items: Vec<SourceHubInboxItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubSeenInput {
    pub slug: String,
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SourceHubInstallOutcome {
    Installed {
        summary: InstalledSourceSummary,
    },
    Fetched {
        payload: String,
    },
    #[serde(rename_all = "camelCase")]
    UnlockRequired {
        cost: i64,
        balance: i64,
        missing_slugs: Vec<String>,
        message: String,
    },
    AuthRequired {
        message: String,
    },
}

pub(crate) fn bind(dir: &Path) {
    let _ = DATA_DIR.set(dir.to_path_buf());
    let path = dir.join(HUB_STATE_FILE);
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Ok(parsed) = serde_json::from_str::<PersistedHubAuth>(&raw) {
            if let Ok(mut guard) = AUTH_STATE.lock() {
                *guard = parsed;
            }
        }
    }
}

fn persist_auth(state: &PersistedHubAuth) {
    let Some(dir) = DATA_DIR.get() else {
        return;
    };
    let path = dir.join(HUB_STATE_FILE);
    let tmp = dir.join(format!("{HUB_STATE_FILE}.tmp"));
    let Ok(bytes) = serde_json::to_vec(state) else {
        return;
    };
    if std::fs::write(&tmp, &bytes).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        if std::fs::rename(&tmp, &path).is_err() {
            let _ = std::fs::write(&path, &bytes);
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

fn current_auth() -> PersistedHubAuth {
    AUTH_STATE.lock().map(|g| g.clone()).unwrap_or_default()
}

fn update_auth<F: FnOnce(&mut PersistedHubAuth)>(f: F) {
    if let Ok(mut guard) = AUTH_STATE.lock() {
        f(&mut guard);
        persist_auth(&guard);
    }
}

fn parse_cookie_header_to_map(raw: Option<&str>) -> BTreeMap<String, String> {
    let mut jar = BTreeMap::new();
    if let Some(s) = raw {
        for part in s.split(';') {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                let key = k.trim();
                if !key.is_empty() {
                    jar.insert(key.to_string(), v.trim().to_string());
                }
            }
        }
    }
    jar
}

fn serialize_cookie_map(jar: &BTreeMap<String, String>) -> Option<String> {
    if jar.is_empty() {
        None
    } else {
        Some(
            jar.iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("; "),
        )
    }
}

fn build_hub_client(target_url: &str) -> Result<reqwest::Client, String> {
    let parsed = url::Url::parse(target_url)
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", e))?;
    let host = parsed.host_str().unwrap_or(HUB_HOST);
    let route = crate::net::ProxyRoute::for_config(&crate::proxy::snapshot(), &parsed);
    crate::net::build_client(host, &[], &route)
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", e))
}

fn base_headers(auth: &PersistedHubAuth, with_origin: bool) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json, text/plain, */*"));
    if with_origin {
        headers.insert(ORIGIN, HeaderValue::from_static(HUB_ORIGIN));
        headers.insert(REFERER, HeaderValue::from_static(HUB_REFERER));
    }
    if let Some(ua) = auth.user_agent.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(val) = HeaderValue::from_str(ua) {
            headers.insert(USER_AGENT, val);
        }
    }
    if let Some(c) = auth.cookie.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(val) = HeaderValue::from_str(c) {
            headers.insert(COOKIE, val);
        }
    }
    headers
}

fn package_headers_for_url(target: &url::Url, auth: &PersistedHubAuth) -> HeaderMap {
    if target.host_str() == Some(HUB_HOST) {
        return base_headers(auth, true);
    }
    // Cross-origin package storage (e.g. pre-signed R2/CDN URL): never leak hub cookies/origin.
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json, text/plain, */*"));
    if let Some(ua) = auth.user_agent.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(val) = HeaderValue::from_str(ua) {
            headers.insert(USER_AGENT, val);
        }
    }
    headers
}

fn resolve_redirect_target(current: &url::Url, location: &str) -> Result<url::Url, String> {
    let trimmed = location.trim();
    if trimmed.is_empty() {
        return Err(i18n_err::key("error.extSourceHubInvalidResponse"));
    }
    let next = current
        .join(trimmed)
        .map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))?;
    let validated = crate::network_policy::parse_target(next.as_str())
        .map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))?;
    if validated.scheme() != "https" {
        return Err(i18n_err::key("error.extSourceHubInvalidResponse"));
    }
    Ok(validated)
}

fn merge_set_cookies(existing: Option<&str>, headers: &HeaderMap) -> Option<String> {
    let mut jar = parse_cookie_header_to_map(existing);
    for hv in headers.get_all(SET_COOKIE) {
        let Ok(raw) = hv.to_str() else {
            continue;
        };
        let first = raw.split(';').next().unwrap_or("").trim();
        if let Some((k, v)) = first.split_once('=') {
            let key = k.trim();
            if !key.is_empty() {
                if v.trim().is_empty() {
                    jar.remove(key);
                } else {
                    jar.insert(key.to_string(), v.trim().to_string());
                }
            }
        }
    }
    serialize_cookie_map(&jar)
}

fn looks_like_verification_challenge(status: u16, headers: &HeaderMap, body: &str) -> bool {
    if headers
        .get("cf-mitigated")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("challenge"))
    {
        return true;
    }
    let content_type = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let trimmed = body.trim_start();
    let head = trimmed.get(..trimmed.len().min(4096)).unwrap_or(trimmed).to_ascii_lowercase();
    let is_html = content_type.contains("text/html")
        || head.starts_with("<!doctype html")
        || head.starts_with("<html");
    if !is_html {
        return false;
    }
    if matches!(status, 403 | 429 | 503) {
        return true;
    }
    head.contains("just a moment")
        || head.contains("challenge-platform")
        || head.contains("_cf_chl")
        || head.contains("cf-browser-verification")
        || head.contains("turnstile")
        || head.contains("verify you are human")
}

async fn read_bounded_text(resp: reqwest::Response) -> Result<String, String> {
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;
    if bytes.len() > MAX_HUB_BODY_BYTES {
        return Err(i18n_err::key("error.extSourceHubInvalidResponse"));
    }
    String::from_utf8(bytes.to_vec()).map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))
}

fn extract_server_error(body: &str, status: u16) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        if let Some(msg) = val.get("error").and_then(Value::as_str) {
            let trimmed = msg.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        if let Some(msg) = val.get("message").and_then(Value::as_str) {
            let trimmed = msg.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    format!("HTTP {status}")
}

fn is_valid_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 128
        && slug
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && !slug.contains("..")
}

async fn login_with_key_internal(api_key: &str) -> Result<Option<String>, String> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err(i18n_err::key("error.extSourceHubKeyEmpty"));
    }
    let url = format!("{HUB_ORIGIN}/api/authors/login");
    let client = build_hub_client(&url)?;
    let auth = current_auth();
    // Preserve any site-verification cookies (e.g. cf_clearance) while replacing session auth.
    let mut headers = base_headers(&auth, true);
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let resp = client
        .post(&url)
        .headers(headers)
        .json(&json!({ "key": key }))
        .send()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;

    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let body = read_bounded_text(resp).await?;
    if looks_like_verification_challenge(status, &resp_headers, &body) {
        return Err(i18n_err::key("error.extSourceHubVerifyRequired"));
    }
    if !(200..300).contains(&status) {
        return Err(i18n_err::fmt1(
            "error.extSourceHubLoginFailed",
            extract_server_error(&body, status),
        ));
    }

    let parsed: Value = serde_json::from_str(&body)
        .map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))?;
    let author_id = parsed
        .get("author")
        .and_then(|a| a.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let next_cookie = merge_set_cookies(auth.cookie.as_deref(), &resp_headers);
    update_auth(|st| {
        st.api_key = Some(key.to_string());
        st.cookie = next_cookie.clone();
        if let Some(ref id) = author_id {
            st.author_id = Some(id.clone());
        }
    });
    Ok(author_id)
}

async fn fetch_me_once(auth: &PersistedHubAuth) -> Result<SourceHubStatus, String> {
    let url = format!("{HUB_ORIGIN}/api/authors/me");
    let client = build_hub_client(&url)?;
    let mut headers = base_headers(auth, true);
    headers.insert(HeaderName::from_static("x-plaza-home"), HeaderValue::from_static("1"));
    let resp = client
        .get(&url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;

    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let body = read_bounded_text(resp).await?;
    if looks_like_verification_challenge(status, &resp_headers, &body) {
        return Err(i18n_err::key("error.extSourceHubVerifyRequired"));
    }
    if let Some(merged) = merge_set_cookies(auth.cookie.as_deref(), &resp_headers) {
        update_auth(|st| {
            st.cookie = Some(merged);
        });
    }
    if !(200..300).contains(&status) {
        return Err(i18n_err::fmt1(
            "error.extSourceHubRequestFailed",
            extract_server_error(&body, status),
        ));
    }
    let mut me: SourceHubStatus = serde_json::from_str(&body)
        .map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))?;
    if let Some(ref author) = me.author {
        if !author.id.is_empty() {
            let id = author.id.clone();
            update_auth(|st| {
                st.author_id = Some(id);
            });
        }
    }
    me.has_saved_key = current_auth()
        .api_key
        .as_deref()
        .is_some_and(|k| !k.is_empty());
    Ok(me)
}

async fn ensure_hub_status(allow_relogin: bool) -> Result<SourceHubStatus, String> {
    let auth = current_auth();
    if auth.cookie.is_some() {
        let me = fetch_me_once(&auth).await?;
        if me.authed {
            return Ok(me);
        }
    }
    if allow_relogin {
        if let Some(key) = auth.api_key.as_deref().filter(|k| !k.trim().is_empty()) {
            if login_with_key_internal(key).await.is_ok() {
                let refreshed = current_auth();
                return fetch_me_once(&refreshed).await;
            }
        }
    }
    Ok(SourceHubStatus {
        has_saved_key: auth.api_key.as_deref().is_some_and(|k| !k.is_empty()),
        ..SourceHubStatus::default()
    })
}

#[tauri::command]
pub async fn source_hub_catalog(force: Option<bool>) -> Result<SourceHubCatalogResponse, String> {
    let auth = current_auth();
    let endpoints: &[&str] = if force.unwrap_or(false) && auth.cookie.is_some() {
        &["/api/catalog/live", "/api/catalog"]
    } else {
        &["/api/catalog"]
    };

    let mut last_err = i18n_err::key("error.extSourceHubInvalidResponse");
    for ep in endpoints {
        let url = format!("{HUB_ORIGIN}{ep}");
        let client = build_hub_client(&url)?;
        let headers = base_headers(&auth, true);
        let resp = match client.get(&url).headers(headers).send().await {
            Ok(r) => r,
            Err(e) => {
                last_err =
                    i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e));
                continue;
            }
        };
        let status = resp.status().as_u16();
        let resp_headers = resp.headers().clone();
        let body = read_bounded_text(resp).await?;
        if looks_like_verification_challenge(status, &resp_headers, &body) {
            return Err(i18n_err::key("error.extSourceHubVerifyRequired"));
        }
        if !(200..300).contains(&status) {
            last_err = i18n_err::fmt1(
                "error.extSourceHubRequestFailed",
                extract_server_error(&body, status),
            );
            continue;
        }
        let parsed: SourceHubCatalogResponse = serde_json::from_str(&body)
            .map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))?;
        return Ok(parsed);
    }
    Err(last_err)
}

#[tauri::command]
pub async fn source_hub_status() -> Result<SourceHubStatus, String> {
    ensure_hub_status(true).await
}

#[tauri::command]
pub async fn source_hub_login(api_key: String) -> Result<SourceHubStatus, String> {
    login_with_key_internal(&api_key).await?;
    let auth = current_auth();
    fetch_me_once(&auth).await
}

#[tauri::command]
pub async fn source_hub_logout(app: tauri::AppHandle) -> Result<SourceHubStatus, String> {
    let auth = current_auth();
    if auth.cookie.is_some() {
        let url = format!("{HUB_ORIGIN}/api/authors/logout");
        if let Ok(client) = build_hub_client(&url) {
            let _ = client
                .post(&url)
                .headers(base_headers(&auth, true))
                .send()
                .await;
        }
    }
    crate::source::browser_fetch::clear_for_source(Some(&app), HUB_VERIFY_SOURCE_ID);
    update_auth(|st| {
        st.api_key = None;
        // Keep cf_clearance if present; drop session auth cookies.
        let mut jar = parse_cookie_header_to_map(st.cookie.as_deref());
        jar.retain(|k, _| k.eq_ignore_ascii_case("cf_clearance") || k.starts_with("__cf"));
        st.cookie = serialize_cookie_map(&jar);
        st.author_id = None;
    });
    Ok(SourceHubStatus::default())
}

#[tauri::command]
pub async fn source_hub_library_patch(
    action: String,
    slugs: Option<Vec<String>>,
    items: Option<Vec<SourceHubSeenInput>>,
) -> Result<SourceHubLibrary, String> {
    let act = action.trim().to_string();
    if !matches!(act.as_str(), "add" | "remove" | "seen" | "removeMissing") {
        return Err(i18n_err::key("error.extSourceHubInvalidResponse"));
    }

    let mut auth = current_auth();
    if auth.cookie.is_none() || auth.author_id.is_none() {
        let _ = ensure_hub_status(true).await?;
        auth = current_auth();
    }
    let author_id = auth
        .author_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| i18n_err::key("error.extSourceHubLoginRequired"))?
        .to_string();

    let payload = match act.as_str() {
        "add" | "remove" | "removeMissing" => {
            let clean: Vec<String> = slugs
                .unwrap_or_default()
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| is_valid_slug(s))
                .collect();
            if clean.is_empty() {
                return Err(i18n_err::key("error.extSourceHubInvalidSlug"));
            }
            json!({ "action": act, "slugs": clean })
        }
        "seen" => {
            let clean: Vec<Value> = items
                .unwrap_or_default()
                .into_iter()
                .filter(|it| is_valid_slug(it.slug.trim()))
                .map(|it| json!({ "slug": it.slug.trim(), "revision": it.revision }))
                .collect();
            if clean.is_empty() {
                return Err(i18n_err::key("error.extSourceHubInvalidSlug"));
            }
            json!({ "action": "seen", "items": clean })
        }
        _ => unreachable!(),
    };

    let url = format!("{HUB_ORIGIN}/api/authors/me/library");
    let client = build_hub_client(&url)?;
    let mut headers = base_headers(&auth, true);
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Ok(hv) = HeaderValue::from_str(&author_id) {
        headers.insert(HeaderName::from_static("x-plaza-author"), hv);
    }

    let resp = client
        .patch(&url)
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;
    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let body = read_bounded_text(resp).await?;
    if looks_like_verification_challenge(status, &resp_headers, &body) {
        return Err(i18n_err::key("error.extSourceHubVerifyRequired"));
    }
    if !(200..300).contains(&status) {
        return Err(i18n_err::fmt1(
            "error.extSourceHubRequestFailed",
            extract_server_error(&body, status),
        ));
    }
    serde_json::from_str::<SourceHubLibrary>(&body)
        .map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))
}

#[tauri::command]
pub async fn source_hub_inbox() -> Result<SourceHubInboxResponse, String> {
    let mut auth = current_auth();
    if auth.cookie.is_none() {
        if let Some(key) = auth.api_key.as_deref().filter(|k| !k.trim().is_empty()) {
            let _ = login_with_key_internal(key).await;
            auth = current_auth();
        }
    }
    if auth.cookie.is_none() {
        return Ok(SourceHubInboxResponse::default());
    }

    let url = format!("{HUB_ORIGIN}/api/authors/me/inbox");
    let client = build_hub_client(&url)?;
    let resp = client
        .get(&url)
        .headers(base_headers(&auth, true))
        .send()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;
    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let body = read_bounded_text(resp).await?;
    if looks_like_verification_challenge(status, &resp_headers, &body) {
        return Err(i18n_err::key("error.extSourceHubVerifyRequired"));
    }
    if status == 401 {
        return Ok(SourceHubInboxResponse::default());
    }
    if !(200..300).contains(&status) {
        return Err(i18n_err::fmt1(
            "error.extSourceHubRequestFailed",
            extract_server_error(&body, status),
        ));
    }
    serde_json::from_str::<SourceHubInboxResponse>(&body)
        .map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))
}

#[tauri::command]
pub async fn source_hub_verify(_app: tauri::AppHandle) -> Result<SourceHubStatus, String> {
    let origins = vec![HUB_ORIGIN.to_string()];
    // Preserve the existing WebView2 session & cookies across re-opens (only cleared on logout)
    // and seed any persisted cookies (e.g. after app restart or API-key login).
    let seed_cookies = parse_cookie_header_to_map(current_auth().cookie.as_deref());

    let bf_req = crate::source::browser_fetch::BrowserFetchRequest::for_manual_site_verify(
        HUB_VERIFY_SOURCE_ID.to_string(),
        "HGhubX Source Hub".to_string(),
        HUB_REFERER.to_string(),
        HUB_ORIGIN.to_string(),
        seed_cookies,
    );

    let bf_resp = crate::source::browser_fetch::execute(bf_req).await?;
    let mut jar = parse_cookie_header_to_map(current_auth().cookie.as_deref());
    for (k, v) in parse_cookie_header_to_map(Some(&bf_resp.cookie_header)) {
        if !k.trim().is_empty() && !v.trim().is_empty() {
            jar.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    for (raw_origin, map) in &bf_resp.cookies_by_origin {
        if let Ok(parsed) = url::Url::parse(raw_origin) {
            if parsed.scheme() == "https"
                && crate::source::browser_fetch::origin_allowed(&parsed, &origins)
            {
                for (k, v) in map {
                    if !k.trim().is_empty() && !v.trim().is_empty() {
                        jar.insert(k.trim().to_string(), v.trim().to_string());
                    }
                }
            }
        }
    }
    for (k, v) in &bf_resp.cookies {
        if !k.trim().is_empty() && !v.trim().is_empty() {
            jar.insert(k.trim().to_string(), v.trim().to_string());
        }
    }

    let next_cookie = serialize_cookie_map(&jar);
    let next_ua = bf_resp
        .user_agent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    update_auth(|st| {
        if next_cookie.is_some() {
            st.cookie = next_cookie.clone();
        }
        if next_ua.is_some() {
            st.user_agent = next_ua.clone();
        }
    });

    ensure_hub_status(true).await
}

#[tauri::command]
pub async fn source_hub_unlock(slugs: Vec<String>) -> Result<SourceHubStatus, String> {
    let clean: Vec<String> = slugs
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| is_valid_slug(s))
        .collect();
    if clean.is_empty() {
        return Err(i18n_err::key("error.extSourceHubInvalidSlug"));
    }

    let mut auth = current_auth();
    if auth.cookie.is_none() {
        if let Some(key) = auth.api_key.as_deref().filter(|k| !k.trim().is_empty()) {
            login_with_key_internal(key).await?;
            auth = current_auth();
        }
    }

    let url = format!("{HUB_ORIGIN}/api/points/unlock");
    let client = build_hub_client(&url)?;
    let mut headers = base_headers(&auth, true);
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let resp = client
        .post(&url)
        .headers(headers)
        .json(&json!({ "slugs": clean }))
        .send()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;

    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let body = read_bounded_text(resp).await?;
    if looks_like_verification_challenge(status, &resp_headers, &body) {
        return Err(i18n_err::key("error.extSourceHubVerifyRequired"));
    }
    if !(200..300).contains(&status) {
        return Err(i18n_err::fmt1(
            "error.extSourceHubUnlockFailed",
            extract_server_error(&body, status),
        ));
    }
    ensure_hub_status(false).await
}

async fn request_download_link_once(
    slug: &str,
    auth: &PersistedHubAuth,
) -> Result<(u16, HeaderMap, String), String> {
    let url = format!("{HUB_ORIGIN}/api/download-link");
    let client = build_hub_client(&url)?;
    let mut headers = base_headers(auth, true);
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

    let mut payload = serde_json::Map::new();
    payload.insert("path".to_string(), Value::String(format!("/s/{slug}.json")));
    if let Some(ref account) = auth.author_id {
        if !account.trim().is_empty() {
            payload.insert("account".to_string(), Value::String(account.clone()));
        }
    }

    let resp = client
        .post(&url)
        .headers(headers)
        .json(&Value::Object(payload))
        .send()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;
    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let body = read_bounded_text(resp).await?;
    Ok((status, resp_headers, body))
}

async fn fetch_package_following_redirects(
    initial_url: url::Url,
    auth: &PersistedHubAuth,
) -> Result<(u16, HeaderMap, String), String> {
    let mut current_url = initial_url;
    for hop in 0..=MAX_DOWNLOAD_REDIRECTS {
        let client = build_hub_client(current_url.as_str())?;
        let headers = package_headers_for_url(&current_url, auth);
        let resp = client
            .get(current_url.as_str())
            .headers(headers)
            .send()
            .await
            .map_err(|e| {
                i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e))
            })?;
        let status = resp.status().as_u16();
        let resp_headers = resp.headers().clone();

        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if hop >= MAX_DOWNLOAD_REDIRECTS {
                return Err(i18n_err::fmt1(
                    "error.extSourceHubRequestFailed",
                    format!("HTTP {status}"),
                ));
            }
            let loc = resp_headers
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| i18n_err::key("error.extSourceHubInvalidResponse"))?;
            current_url = resolve_redirect_target(&current_url, loc)?;
            continue;
        }

        let body = read_bounded_text(resp).await?;
        return Ok((status, resp_headers, body));
    }
    Err(i18n_err::key("error.extSourceHubInvalidResponse"))
}

#[tauri::command]
pub async fn source_hub_install(
    app: tauri::AppHandle,
    slug: String,
    activate: Option<bool>,
    fetch_only: Option<bool>,
) -> Result<SourceHubInstallOutcome, String> {
    let slug = slug.trim().to_string();
    if !is_valid_slug(&slug) {
        return Err(i18n_err::key("error.extSourceHubInvalidSlug"));
    }

    let mut auth = current_auth();
    if auth.cookie.is_none() || auth.author_id.is_none() {
        if auth.api_key.as_deref().is_some_and(|k| !k.trim().is_empty()) || auth.cookie.is_some() {
            let _ = ensure_hub_status(true).await;
            auth = current_auth();
        }
    }

    let (mut status, mut resp_headers, mut body) = request_download_link_once(&slug, &auth).await?;
    if looks_like_verification_challenge(status, &resp_headers, &body) {
        return Err(i18n_err::key("error.extSourceHubVerifyRequired"));
    }
    if (status == 401 || status == 403)
        && auth.api_key.as_deref().is_some_and(|k| !k.trim().is_empty())
    {
        if let Some(key) = auth.api_key.clone() {
            if login_with_key_internal(&key).await.is_ok() {
                auth = current_auth();
                let retry = request_download_link_once(&slug, &auth).await?;
                status = retry.0;
                resp_headers = retry.1;
                body = retry.2;
                if looks_like_verification_challenge(status, &resp_headers, &body) {
                    return Err(i18n_err::key("error.extSourceHubVerifyRequired"));
                }
            }
        }
    }

    if status == 402 {
        let val: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let cost = val.get("cost").and_then(Value::as_i64).unwrap_or(0);
        let balance = val.get("balance").and_then(Value::as_i64).unwrap_or(0);
        let missing_slugs = val
            .get("missingSlugs")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec![slug.clone()]);
        let message = extract_server_error(&body, status);
        return Ok(SourceHubInstallOutcome::UnlockRequired {
            cost,
            balance,
            missing_slugs,
            message,
        });
    }

    if status == 401 || status == 403 {
        return Ok(SourceHubInstallOutcome::AuthRequired {
            message: extract_server_error(&body, status),
        });
    }

    if !(200..300).contains(&status) {
        return Err(i18n_err::fmt1(
            "error.extSourceHubRequestFailed",
            extract_server_error(&body, status),
        ));
    }

    let parsed: Value = serde_json::from_str(&body)
        .map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))?;
    let raw_url = parsed
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| i18n_err::key("error.extSourceHubInvalidResponse"))?;

    let download_url = if raw_url.starts_with('/') {
        format!("{HUB_ORIGIN}{raw_url}")
    } else {
        raw_url.to_string()
    };
    let parsed_dl = url::Url::parse(&download_url)
        .map_err(|_| i18n_err::key("error.extSourceHubInvalidResponse"))?;
    if parsed_dl.scheme() != "https" || parsed_dl.host_str() != Some(HUB_HOST) {
        return Err(i18n_err::key("error.extSourceHubInvalidResponse"));
    }

    let (pkg_status, pkg_headers, pkg_text) =
        fetch_package_following_redirects(parsed_dl, &auth).await?;
    if looks_like_verification_challenge(pkg_status, &pkg_headers, &pkg_text) {
        return Err(i18n_err::key("error.extSourceHubVerifyRequired"));
    }
    if !(200..300).contains(&pkg_status) {
        return Err(i18n_err::fmt1(
            "error.extSourceHubRequestFailed",
            extract_server_error(&pkg_text, pkg_status),
        ));
    }

    if fetch_only.unwrap_or(false) {
        return Ok(SourceHubInstallOutcome::Fetched { payload: pkg_text });
    }

    // Reuse upstream's modern `source_resolve_import` pipeline (with AppHandle) so
    // overwrite, rollback metadata, WebView2 session cleanup, and active side effects
    // stay 100% aligned with upstream changes.
    let resolved = crate::source::commands::source_resolve_import(
        app,
        pkg_text,
        Some(activate.unwrap_or(false)),
    )
    .await?;
    match resolved {
        crate::source::commands::SourceResolveResult::Imported { summary } => {
            Ok(SourceHubInstallOutcome::Installed { summary: *summary })
        }
        crate::source::commands::SourceResolveResult::BundleImported {
            imported,
            failed,
            ..
        } => {
            if let Some(summary) = imported.into_iter().next() {
                Ok(SourceHubInstallOutcome::Installed { summary })
            } else {
                Err(failed
                    .into_iter()
                    .next()
                    .map(|f| f.error)
                    .unwrap_or_else(|| i18n_err::key("error.extSourceHubInvalidResponse")))
            }
        }
        crate::source::commands::SourceResolveResult::Subscription { .. } => {
            Err(i18n_err::key("error.sourceSubscriptionNotSupportedDirect"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_slug_rejects_traversal_and_spaces() {
        assert!(is_valid_slug("demo-source_v1.2"));
        assert!(!is_valid_slug(""));
        assert!(!is_valid_slug("../etc/passwd"));
        assert!(!is_valid_slug("bad slug"));
        assert!(!is_valid_slug("foo/bar"));
    }

    #[test]
    fn merge_set_cookies_updates_and_preserves_entries() {
        let mut headers = HeaderMap::new();
        headers.append(
            SET_COOKIE,
            HeaderValue::from_static("hg_author=tok123; Path=/; HttpOnly; SameSite=Lax"),
        );
        let merged = merge_set_cookies(Some("other=abc"), &headers).unwrap();
        assert!(merged.contains("hg_author=tok123"));
        assert!(merged.contains("other=abc"));
    }

    #[test]
    fn cross_origin_package_headers_strip_cookies_and_origin() {
        let auth = PersistedHubAuth {
            api_key: None,
            cookie: Some("hg_author=secret; cf_clearance=abc".to_string()),
            author_id: Some("auth_1".to_string()),
            user_agent: Some("TestAgent/1.0".to_string()),
        };
        let hub_url = url::Url::parse("https://hub.zxsos.codes/s/demo.json?ticket=1").unwrap();
        let hub_hdrs = package_headers_for_url(&hub_url, &auth);
        assert!(hub_hdrs.contains_key(COOKIE));
        assert!(hub_hdrs.contains_key(ORIGIN));
        assert!(hub_hdrs.contains_key(REFERER));

        let r2_url = url::Url::parse(
            "https://storage.r2.cloudflarestorage.com/pkg/demo.json?X-Amz-Signature=deadbeef",
        )
        .unwrap();
        let r2_hdrs = package_headers_for_url(&r2_url, &auth);
        assert!(!r2_hdrs.contains_key(COOKIE));
        assert!(!r2_hdrs.contains_key(ORIGIN));
        assert!(!r2_hdrs.contains_key(REFERER));
        assert_eq!(
            r2_hdrs.get(USER_AGENT).and_then(|v| v.to_str().ok()),
            Some("TestAgent/1.0")
        );
    }

    #[test]
    fn redirect_target_enforces_https_and_public_host() {
        let cur = url::Url::parse("https://hub.zxsos.codes/s/demo.json?ticket=1").unwrap();
        let ok = resolve_redirect_target(
            &cur,
            "https://bucket.r2.cloudflarestorage.com/pkg/abc.json?sig=1",
        )
        .expect("https public redirect allowed");
        assert_eq!(ok.scheme(), "https");
        assert!(resolve_redirect_target(&cur, "http://bucket.r2.cloudflarestorage.com/a.json").is_err());
        assert!(resolve_redirect_target(&cur, "https://127.0.0.1/secret.json").is_err());
    }

    #[test]
    fn parses_real_catalog_capabilities_object_and_unix_timestamps() {
        let raw = r#"{
            "items": [{
                "slug": "demo-feed",
                "baseManifestId": "demo-feed",
                "groupId": null,
                "groupName": null,
                "isGroupPinned": false,
                "name": "Demo Source",
                "version": "1.2.3",
                "description": "Sample description",
                "topics": ["影视", "短剧"],
                "authorNote": "",
                "author": "Tester",
                "authorId": "auth_1",
                "authorNickname": "Tester",
                "coowners": [{"authorId": "auth_2", "nickname": "Co", "joinedAt": 1798616000}],
                "networkMode": "browser",
                "origins": ["https://example.com"],
                "capabilities": {
                    "home": true, "search": true, "categories": true, "rankings": false,
                    "authors": false, "posts": true, "account": true, "lines": true,
                    "hls": true, "mp4": false
                },
                "signatureStatus": "self_signed",
                "signatureFingerprint": "abc123",
                "rawBytes": 12000,
                "originalRawBytes": 14000,
                "codeMinified": true,
                "importCount": 512,
                "likeCount": 42,
                "unavailableCount": 0,
                "commentCount": 3,
                "recentUnavailable7d": 0,
                "recentLikes7d": 12,
                "healthWarning": false,
                "isFeatured": true,
                "isAdult": false,
                "updateCount": 5,
                "contentUpdatedAt": 1798616236,
                "createdAt": 1798000000,
                "updatedAt": 1798616236
            }]
        }"#;
        let parsed: SourceHubCatalogResponse = serde_json::from_str(raw).expect("valid catalog");
        assert_eq!(parsed.items.len(), 1);
        let item = &parsed.items[0];
        assert!(item.capabilities.home);
        assert!(item.capabilities.posts);
        assert!(item.capabilities.account);
        assert!(item.capabilities.lines);
        assert!(!item.capabilities.mp4);
        assert_eq!(item.updated_at, Some(1798616236));
        assert_eq!(item.created_at, Some(1798000000));
        assert_eq!(item.update_count, 5);
        assert_eq!(item.coowners.len(), 1);
    }

    #[test]
    fn parses_real_authors_me_with_library_and_unix_timestamps() {
        let raw = r#"{
            "authed": true,
            "isAdmin": false,
            "author": {"id": "auth_1", "nickname": "Tester", "createdAt": 1798000000},
            "telegramBound": true,
            "telegramSuffix": "1234",
            "channelFrozen": false,
            "channelVerifiedAt": 1798600000,
            "points": 120,
            "checkinDays": 7,
            "checkinStreak": 3,
            "unlockedSlugs": ["demo-feed"],
            "library": {
                "authorId": "auth_1",
                "saved": [{"slug": "demo-feed", "version": "1.2.0", "revision": 4, "at": 1798500000}],
                "following": [{"id": "auth_2", "nickname": "Author2"}],
                "excluded": [],
                "cart": []
            }
        }"#;
        let me: SourceHubStatus = serde_json::from_str(raw).expect("valid me");
        assert!(me.authed);
        assert_eq!(me.points, 120);
        assert_eq!(me.author.as_ref().unwrap().created_at, Some(1798000000));
        let lib = me.library.as_ref().unwrap();
        assert_eq!(lib.saved.len(), 1);
        assert_eq!(lib.saved[0].revision, 4);
        assert_eq!(lib.following.len(), 1);
    }

    #[test]
    fn detects_cf_challenge_html() {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/html; charset=UTF-8"));
        assert!(looks_like_verification_challenge(
            403,
            &headers,
            "<!DOCTYPE html><html><title>Just a moment...</title></html>"
        ));
        let mut json_headers = HeaderMap::new();
        json_headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        assert!(!looks_like_verification_challenge(200, &json_headers, r#"{"items":[]}"#));
    }
}
