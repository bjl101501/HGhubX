//! Strictly validated HTTP client for custom danmaku servers and direct URLs.
//!
//! Security boundary:
//! - Default mode enforces strict HTTPS + public IP + DNS pinning via HGhubX's shared pool.
//! - Per-server `allow_local_http` opts in a single user-configured server to plain HTTP or
//!   RFC1918/loopback LAN addresses, bypasses system proxies for private hosts, and locks
//!   every redirect hop to the same host so a LAN server cannot bounce to arbitrary私网 hosts.
//! - Error strings NEVER include tokens, URL paths, or query parameters (host + status only).

use std::collections::HashMap;
use std::time::Duration;
use url::{Host, Url};

pub const MAX_DANMAKU_RESPONSE_BYTES: usize = 12 * 1024 * 1024;
const DANMAKU_TIMEOUT_SECS: u64 = 45;
const MAX_REDIRECTS: usize = 5;

fn is_local_or_private_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => !crate::network_policy::allowed_ip(ip.into()),
        Some(Host::Ipv6(ip)) => !crate::network_policy::allowed_ip(ip.into()),
        Some(Host::Domain(name)) => {
            let trimmed = name.trim_end_matches('.').to_ascii_lowercase();
            ["localhost", "local", "internal", "home.arpa"]
                .iter()
                .any(|suffix| {
                    trimmed == *suffix
                        || trimmed
                            .strip_suffix(suffix)
                            .is_some_and(|prefix| prefix.ends_with('.'))
                })
        }
        None => false,
    }
}

fn host_label(url: &Url) -> String {
    url.host_str().unwrap_or("unknown").to_string()
}

pub fn normalize_server_base(
    raw_url: &str,
    token: Option<&str>,
    allow_local_http: bool,
) -> Result<Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(crate::i18n_err::key("error.danmakuInvalidServerUrl"));
    }
    let effective_strict = !allow_local_http && crate::network_policy::strict_security();
    let mut url = crate::network_policy::parse_target_with_mode(trimmed, effective_strict)
        .map_err(|e| {
            if e.starts_with("SEC_POLICY_") {
                e
            } else {
                crate::i18n_err::key("error.danmakuInvalidServerUrl")
            }
        })?;
    if !allow_local_http && url.scheme() != "https" {
        return Err("SEC_POLICY_HTTPS_ONLY".into());
    }
    url.set_query(None);
    url.set_fragment(None);

    let mut path = url.path().trim_end_matches('/').to_string();
    let lower = path.to_ascii_lowercase();
    if lower.ends_with("/api/v2") {
        path.truncate(path.len() - "/api/v2".len());
        path = path.trim_end_matches('/').to_string();
    } else if lower.ends_with("/api") {
        path.truncate(path.len() - "/api".len());
        path = path.trim_end_matches('/').to_string();
    }

    if let Some(raw_tok) = token {
        let tok = raw_tok.trim().trim_matches('/');
        if !tok.is_empty() {
            if tok
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '?' | '#' | '/'))
            {
                return Err(crate::i18n_err::key("error.danmakuInvalidToken"));
            }
            let suffix = format!("/{tok}");
            if !path.ends_with(&suffix) {
                path.push_str(&suffix);
            }
        }
    }

    url.set_path(&path);
    Ok(url)
}

pub fn build_api_url(base: &Url, relative_path: &str) -> Result<Url, String> {
    let mut out = base.clone();
    let base_path = base.path().trim_end_matches('/');
    let rel = relative_path.trim_start_matches('/');
    out.set_path(&format!("{base_path}/{rel}"));
    out.set_query(None);
    out.set_fragment(None);
    Ok(out)
}

fn sanitize_extra_headers(extra: Option<&HashMap<String, String>>) -> Vec<(String, String)> {
    let Some(map) = extra else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (k, v) in map {
        let lower = k.trim().to_ascii_lowercase();
        if !matches!(lower.as_str(), "referer" | "user-agent" | "origin") {
            continue;
        }
        let val = v.trim();
        if val.is_empty() || val.len() > 512 || val.chars().any(char::is_control) {
            continue;
        }
        out.push((lower, val.to_string()));
    }
    out
}

fn build_direct_lan_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .tls_backend_preconfigured(crate::net_pool::rustls_client_config()?)
        .user_agent("HGhubX/1.0")
        .timeout(Duration::from_secs(DANMAKU_TIMEOUT_SECS))
        .connect_timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .gzip(true)
        .no_proxy()
        .build()
        .map_err(|_| crate::i18n_err::key("error.httpClientBuildFailed"))
}

pub async fn danmaku_http_request(
    method: &str,
    raw_url: &str,
    body: Option<&[u8]>,
    extra_headers: Option<&HashMap<String, String>>,
    allow_local_http: bool,
) -> Result<(u16, String), String> {
    let effective_strict = !allow_local_http && crate::network_policy::strict_security();
    let mut current = crate::network_policy::parse_target_with_mode(raw_url, effective_strict)?;
    if !allow_local_http && current.scheme() != "https" {
        return Err("SEC_POLICY_HTTPS_ONLY".into());
    }
    let initial_host = host_label(&current);
    let initial_is_local = allow_local_http && is_local_or_private_host(&current);
    let headers = sanitize_extra_headers(extra_headers);
    let mut active_method = method.trim().to_ascii_uppercase();
    let mut active_body = body.map(|b| b.to_vec());
    let timeout = Duration::from_secs(DANMAKU_TIMEOUT_SECS);

    for hop in 0..=MAX_REDIRECTS {
        if !allow_local_http && current.scheme() != "https" {
            return Err("SEC_POLICY_HTTPS_ONLY".into());
        }
        let host = host_label(&current);
        let client = if allow_local_http && is_local_or_private_host(&current) {
            std::sync::Arc::new(build_direct_lan_client()?)
        } else {
            let proxy_cfg = crate::proxy::snapshot();
            let snap = if proxy_cfg.mode == crate::proxy::Mode::System {
                Some(crate::net_pool::warm_proxy_snapshot().await)
            } else {
                None
            };
            let route = crate::net::ProxyRoute::for_config_with_snapshot(
                &proxy_cfg,
                &current,
                snap.as_deref(),
            );
            let use_public_dns = !route.active && crate::net::prefers_public_dns(&host);
            let (_, pooled) = route
                .client_for_target(current.clone(), effective_strict, &proxy_cfg, use_public_dns)
                .await?;
            pooled
        };

        let req_method = if active_method == "POST" {
            reqwest::Method::POST
        } else {
            reqwest::Method::GET
        };
        let mut req = client
            .request(req_method, current.clone())
            .timeout(timeout)
            .header("Accept", "application/json, application/xml, text/xml, */*");
        let mut has_ua = false;
        for (k, v) in &headers {
            if k == "user-agent" {
                has_ua = true;
            }
            req = req.header(k.as_str(), v.as_str());
        }
        if !has_ua {
            req = req.header("User-Agent", "HGhubX/1.0");
        }
        if let Some(ref b) = active_body {
            req = req
                .header("Content-Type", "application/json")
                .body(b.clone());
        }

        let mut resp = req.send().await.map_err(|e| {
            let redacted = crate::net::redact_error_proxy_auth(&crate::net::err_text(&e));
            if e.is_timeout() {
                "NET_TIMEOUT".to_string()
            } else if crate::net::is_proxy_error(&redacted) {
                "NET_PROXY".to_string()
            } else if e.is_connect() {
                format!("NET_CONN ({host})")
            } else {
                format!("NET_CONN ({host})")
            }
        })?;

        let status = resp.status();
        if status.is_redirection() {
            if hop >= MAX_REDIRECTS {
                return Err("NET_REDIRECT_LIMIT".into());
            }
            let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) else {
                return Err("NET_REDIRECT_MISSING".into());
            };
            let next = crate::network_policy::redirect_target_with_mode(
                &current,
                loc,
                effective_strict,
            )?;
            if (initial_is_local || (allow_local_http && is_local_or_private_host(&next)))
                && !host_label(&next).eq_ignore_ascii_case(&initial_host)
            {
                return Err("SEC_POLICY_PRIVATE_ADDR".into());
            }
            if matches!(status.as_u16(), 301 | 302 | 303) && active_method == "POST" {
                active_method = "GET".into();
                active_body = None;
            }
            current = next;
            continue;
        }

        if status.as_u16() == 429 {
            return Err(crate::i18n_err::key("error.danmakuRateLimited"));
        }

        if let Some(len) = resp.content_length() {
            if len as usize > MAX_DANMAKU_RESPONSE_BYTES {
                return Err(crate::i18n_err::key("error.danmakuResponseTooLarge"));
            }
        }
        let ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        let mut buf = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| if e.is_timeout() { "NET_TIMEOUT".into() } else { format!("NET_CONN ({host})") })?
        {
            if buf.len().saturating_add(chunk.len()) > MAX_DANMAKU_RESPONSE_BYTES {
                return Err(crate::i18n_err::key("error.danmakuResponseTooLarge"));
            }
            buf.extend_from_slice(&chunk);
        }

        let text = String::from_utf8_lossy(&buf).into_owned();
        if status.is_success() && ct.starts_with("text/html") {
            return Err(crate::i18n_err::key("error.danmakuInvalidResponse"));
        }
        return Ok((status.as_u16(), text));
    }

    Err("NET_REDIRECT_LIMIT".into())
}
