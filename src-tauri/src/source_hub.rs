//! [fork-ext] Source Hub integration (https://hub.zxsos.codes/).
//! Proxies catalog browsing, author API-key login, signed package download links,
//! points unlock, and one-click local source install/update through the app's
//! configured proxy without exposing session cookies to the renderer.

use crate::i18n_err;
use crate::source::store::InstalledSourceSummary;
use once_cell::sync::Lazy;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, CONTENT_TYPE, COOKIE, ORIGIN, REFERER, SET_COOKIE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const HUB_ORIGIN: &str = "https://hub.zxsos.codes";
const HUB_HOST: &str = "hub.zxsos.codes";
const HUB_REFERER: &str = "https://hub.zxsos.codes/";
const HUB_STATE_FILE: &str = "ext_source_hub.json";
const MAX_HUB_BODY_BYTES: usize = 8 * 1024 * 1024;

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static AUTH_STATE: Lazy<Mutex<PersistedHubAuth>> = Lazy::new(|| Mutex::new(PersistedHubAuth::default()));

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedHubAuth {
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default)]
    cookie: Option<String>,
    #[serde(default)]
    author_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubAuthor {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub nickname: String,
    #[serde(default)]
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    pub points: i64,
    #[serde(default)]
    pub author: Option<SourceHubAuthor>,
    #[serde(default)]
    pub unlocked_slugs: Vec<String>,
    #[serde(default)]
    pub has_saved_key: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    pub network_mode: Option<String>,
    #[serde(default)]
    pub origins: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub signature_status: Option<String>,
    #[serde(default)]
    pub raw_bytes: u64,
    #[serde(default)]
    pub import_count: u64,
    #[serde(default)]
    pub like_count: u64,
    #[serde(default)]
    pub unavailable_count: u64,
    #[serde(default)]
    pub comment_count: u64,
    #[serde(default)]
    pub health_warning: bool,
    #[serde(default)]
    pub is_featured: bool,
    #[serde(default)]
    pub is_adult: bool,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHubCatalogResponse {
    #[serde(default)]
    pub items: Vec<SourceHubItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SourceHubInstallOutcome {
    Installed {
        summary: InstalledSourceSummary,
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
        let _ = std::fs::rename(&tmp, &path);
    }
}

fn current_auth() -> PersistedHubAuth {
    AUTH_STATE
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

fn update_auth<F: FnOnce(&mut PersistedHubAuth)>(f: F) {
    if let Ok(mut guard) = AUTH_STATE.lock() {
        f(&mut guard);
        persist_auth(&guard);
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

fn base_headers(cookie: Option<&str>, with_origin: bool) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json, text/plain, */*"));
    if with_origin {
        headers.insert(ORIGIN, HeaderValue::from_static(HUB_ORIGIN));
        headers.insert(REFERER, HeaderValue::from_static(HUB_REFERER));
    }
    if let Some(c) = cookie.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(val) = HeaderValue::from_str(c) {
            headers.insert(COOKIE, val);
        }
    }
    headers
}

fn merge_set_cookies(existing: Option<&str>, headers: &HeaderMap) -> Option<String> {
    let mut jar: BTreeMap<String, String> = BTreeMap::new();
    if let Some(raw) = existing {
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                let key = k.trim();
                if !key.is_empty() {
                    jar.insert(key.to_string(), v.trim().to_string());
                }
            }
        }
    }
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
    if jar.is_empty() {
        None
    } else {
        Some(
            jar.into_iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("; "),
        )
    }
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
    let mut headers = base_headers(None, true);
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
    let next_cookie = merge_set_cookies(None, &resp_headers);
    update_auth(|st| {
        st.api_key = Some(key.to_string());
        st.cookie = next_cookie.clone();
        if let Some(ref id) = author_id {
            st.author_id = Some(id.clone());
        }
    });
    Ok(author_id)
}

async fn fetch_me_once(cookie: Option<&str>) -> Result<SourceHubStatus, String> {
    let url = format!("{HUB_ORIGIN}/api/authors/me");
    let client = build_hub_client(&url)?;
    let headers = base_headers(cookie, true);
    let resp = client
        .get(&url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;

    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let body = read_bounded_text(resp).await?;
    if let Some(merged) = merge_set_cookies(cookie, &resp_headers) {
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
    me.has_saved_key = current_auth().api_key.as_deref().is_some_and(|k| !k.is_empty());
    Ok(me)
}

async fn ensure_hub_status(allow_relogin: bool) -> Result<SourceHubStatus, String> {
    let auth = current_auth();
    if auth.cookie.is_some() {
        let me = fetch_me_once(auth.cookie.as_deref()).await?;
        if me.authed {
            return Ok(me);
        }
    }
    if allow_relogin {
        if let Some(key) = auth.api_key.as_deref().filter(|k| !k.trim().is_empty()) {
            if login_with_key_internal(key).await.is_ok() {
                let refreshed = current_auth();
                return fetch_me_once(refreshed.cookie.as_deref()).await;
            }
        }
    }
    Ok(SourceHubStatus {
        authed: false,
        is_admin: false,
        channel_frozen: false,
        telegram_bound: false,
        points: 0,
        author: None,
        unlocked_slugs: Vec::new(),
        has_saved_key: auth.api_key.as_deref().is_some_and(|k| !k.is_empty()),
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
        let headers = base_headers(auth.cookie.as_deref(), true);
        let resp = match client.get(&url).headers(headers).send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e));
                continue;
            }
        };
        let status = resp.status().as_u16();
        let body = read_bounded_text(resp).await?;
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
    fetch_me_once(auth.cookie.as_deref()).await
}

#[tauri::command]
pub async fn source_hub_logout() -> Result<SourceHubStatus, String> {
    let auth = current_auth();
    if let Some(cookie) = auth.cookie.as_deref() {
        let url = format!("{HUB_ORIGIN}/api/authors/logout");
        if let Ok(client) = build_hub_client(&url) {
            let _ = client
                .post(&url)
                .headers(base_headers(Some(cookie), true))
                .send()
                .await;
        }
    }
    update_auth(|st| {
        st.api_key = None;
        st.cookie = None;
        st.author_id = None;
    });
    Ok(SourceHubStatus {
        authed: false,
        is_admin: false,
        channel_frozen: false,
        telegram_bound: false,
        points: 0,
        author: None,
        unlocked_slugs: Vec::new(),
        has_saved_key: false,
    })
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
    let mut headers = base_headers(auth.cookie.as_deref(), true);
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let resp = client
        .post(&url)
        .headers(headers)
        .json(&json!({ "slugs": clean }))
        .send()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;

    let status = resp.status().as_u16();
    let body = read_bounded_text(resp).await?;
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
) -> Result<(u16, String), String> {
    let url = format!("{HUB_ORIGIN}/api/download-link");
    let client = build_hub_client(&url)?;
    let mut headers = base_headers(auth.cookie.as_deref(), true);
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
    let body = read_bounded_text(resp).await?;
    Ok((status, body))
}

#[tauri::command]
pub async fn source_hub_install(
    slug: String,
    activate: Option<bool>,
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

    let (mut status, mut body) = request_download_link_once(&slug, &auth).await?;
    if (status == 401 || status == 403)
        && auth.api_key.as_deref().is_some_and(|k| !k.trim().is_empty())
    {
        if let Some(key) = auth.api_key.clone() {
            if login_with_key_internal(&key).await.is_ok() {
                auth = current_auth();
                let retry = request_download_link_once(&slug, &auth).await?;
                status = retry.0;
                body = retry.1;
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

    let client = build_hub_client(&download_url)?;
    let pkg_resp = client
        .get(&download_url)
        .headers(base_headers(auth.cookie.as_deref(), true))
        .send()
        .await
        .map_err(|e| i18n_err::fmt1("error.extSourceHubRequestFailed", crate::net::err_text(&e)))?;
    let pkg_status = pkg_resp.status().as_u16();
    let pkg_text = read_bounded_text(pkg_resp).await?;
    if !(200..300).contains(&pkg_status) {
        return Err(i18n_err::fmt1(
            "error.extSourceHubRequestFailed",
            extract_server_error(&pkg_text, pkg_status),
        ));
    }

    let summary = crate::source::commands::source_import(pkg_text, Some(activate.unwrap_or(false))).await?;
    Ok(SourceHubInstallOutcome::Installed { summary })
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
}
