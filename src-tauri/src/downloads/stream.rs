use crate::i18n_err;
use crate::media_cenc::{
    decrypt_mp4_for_stream_in_place, inspect_top_level_boxes, parse_moov_in_region, Mp4CencIndex,
    Mp4CencKeySet, ParsedMoov, TopLevelLayout, MAX_CENC_MOOV_BYTES,
};
use crate::media_decrypt::{transform_window_async, StreamDecryptPlan};
use crate::media_referer::{
    can_retry_without_referer, forget_no_referer, propagate_redirect_headers, remember_no_referer,
    resolve_media_headers, DecryptUrlRole, ResolvedMediaHeaders,
};
use crate::media_unwrap::{looks_like_wrapped_prefix, sniff_unwrapped_mime};
use crate::net::{
    base, client_for_dns, err_text, mark_public_dns, prefers_public_dns, proxy_active,
    redact_error_proxy_auth,
};
use crate::network_policy;
use crate::source::manifest::HlsUnwrapSpec;
use reqwest::header::RANGE;
use reqwest::StatusCode;
use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::fs::File;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

const MAX_REDIRECT_HOPS: usize = 5;
const CHUNK_TIMEOUT_SECS: u64 = 35;
const MAX_DIRECT_RETRIES: usize = 6;
const MAX_BUFFERED_TRANSFORM_BYTES: usize = 256 * 1024 * 1024;
const PROGRESS_EMIT_INTERVAL_MS: u128 = 180;
const PROGRESS_EMIT_DELTA_BYTES: u64 = 128 * 1024;

pub(super) struct OpenedStream {
    pub(super) response: reqwest::Response,
    pub(super) final_url: String,
    pub(super) content_type: Option<String>,
    pub(super) total_bytes: Option<u64>,
    pub(super) status: StatusCode,
    pub(super) content_range_start: Option<u64>,
}

fn check_cancelled(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Acquire) {
        Err(i18n_err::key("error.extDownloadCancelled"))
    } else {
        Ok(())
    }
}

fn parse_content_range_header(val: Option<&reqwest::header::HeaderValue>) -> Option<(u64, Option<u64>)> {
    let raw = val?.to_str().ok()?.trim();
    let rest = raw.strip_prefix("bytes ")?.trim();
    let (range_part, total_part) = rest.split_once('/')?;
    let total = if total_part.trim() == "*" {
        None
    } else {
        total_part.trim().parse::<u64>().ok()
    };
    let (start_str, _end_str) = range_part.split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    Some((start, total))
}

async fn send_once_with_redirects(
    url: &str,
    range_header: Option<&str>,
    accept: Option<&str>,
    headers: &ResolvedMediaHeaders,
    public_dns: bool,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Result<(reqwest::Response, String), String> {
    let mut next = network_policy::parse_target(url).map_err(|e| redact_error_proxy_auth(&e))?;
    for hop in 0..=MAX_REDIRECT_HOPS {
        check_cancelled(cancel)?;
        let (target, http) = client_for_dns(next.as_str(), public_dns)
            .await
            .map_err(|e| redact_error_proxy_auth(&e))?;
        let mut req = http.get(target.clone()).timeout(timeout);
        if let Some(a) = accept {
            req = req.header("Accept", a);
        }
        if let Some(r) = range_header {
            req = req.header(RANGE, r);
        }
        req = headers.apply(req, &target);
        let resp = tokio::time::timeout(timeout, req.send())
            .await
            .map_err(|_| "NET_TIMEOUT".to_string())?
            .map_err(|e| err_text(&e))?;
        if !matches!(resp.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok((resp, target.to_string()));
        }
        if hop == MAX_REDIRECT_HOPS {
            return Err("NET_REDIRECT_LIMIT".to_string());
        }
        let location = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| "NET_REDIRECT_MISSING_LOCATION".to_string())?;
        next = network_policy::redirect_target(&target, location)
            .map_err(|e| redact_error_proxy_auth(&e))?;
    }
    Err("NET_REDIRECT_LIMIT".to_string())
}

pub(super) async fn open_download_stream(
    url: &str,
    range_header: Option<&str>,
    accept: Option<&str>,
    timeout_secs: u64,
    cancel: &AtomicBool,
) -> Result<OpenedStream, String> {
    check_cancelled(cancel)?;
    let base_origin = base();
    let initial_target = network_policy::parse_target(url).ok();
    let initial_host = initial_target
        .as_ref()
        .and_then(|u| u.host_str())
        .map(str::to_string)
        .unwrap_or_default();
    let allow_public_dns = initial_target.as_ref().is_some_and(|u| !proxy_active(u));
    let mut use_public_dns = allow_public_dns
        && !initial_host.is_empty()
        && prefers_public_dns(&initial_host);
    let resolved = resolve_media_headers(&base_origin, url, initial_target.as_ref());
    let timeout = Duration::from_secs(timeout_secs.max(10));

    let (mut resp, mut final_url) = match send_once_with_redirects(
        url,
        range_header,
        accept,
        &resolved,
        use_public_dns,
        timeout,
        cancel,
    )
    .await
    {
        Ok(res) => res,
        Err(first_err) => {
            check_cancelled(cancel)?;
            let can_pub_dns = !use_public_dns
                && allow_public_dns
                && initial_target
                    .as_ref()
                    .is_some_and(|u| crate::media_dns::eligible(u, &first_err));
            if !can_pub_dns {
                return Err(i18n_err::fmt1(
                    "error.extDownloadRequestFailed",
                    redact_error_proxy_auth(&first_err),
                ));
            }
            use_public_dns = true;
            match send_once_with_redirects(
                url,
                range_header,
                accept,
                &resolved,
                true,
                timeout,
                cancel,
            )
            .await
            {
                Ok(res) => {
                    if !initial_host.is_empty() {
                        mark_public_dns(&initial_host, true);
                    }
                    res
                }
                Err(second_err) => {
                    return Err(i18n_err::fmt1(
                        "error.extDownloadRequestFailed",
                        redact_error_proxy_auth(&second_err),
                    ));
                }
            }
        }
    };

    if !resolved.custom_referer
        && can_retry_without_referer(
            &base_origin,
            Some(resp.url()),
            resolved.referer.is_some(),
            resp.status().as_u16(),
        )
    {
        check_cancelled(cancel)?;
        let no_ref = resolved.without_referer();
        if let Ok((retry_resp, retry_final)) = send_once_with_redirects(
            url,
            range_header,
            accept,
            &no_ref,
            use_public_dns,
            timeout,
            cancel,
        )
        .await
        {
            if retry_resp.status().is_success() {
                remember_no_referer(&base_origin, initial_target.as_ref());
                remember_no_referer(&base_origin, Some(retry_resp.url()));
            }
            resp = retry_resp;
            final_url = retry_final;
        }
    } else if !resolved.custom_referer
        && resolved.referer.is_none()
        && resp.status().as_u16() == 403
    {
        forget_no_referer(&base_origin, initial_target.as_ref());
        forget_no_referer(&base_origin, Some(resp.url()));
    }

    propagate_redirect_headers(url, initial_target.as_ref(), resp.url());

    let status = resp.status();
    if !(status.is_success() || status == StatusCode::PARTIAL_CONTENT) {
        return Err(i18n_err::fmt1(
            "error.extDownloadHttpStatus",
            status.as_u16().to_string(),
        ));
    }

    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or(s).trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let content_range = parse_content_range_header(resp.headers().get(reqwest::header::CONTENT_RANGE));
    let total_bytes = content_range
        .and_then(|(_, total)| total)
        .or_else(|| {
            resp.content_length().and_then(|len| {
                content_range.map(|(s, _)| s.saturating_add(len)).or(Some(len))
            })
        });

    Ok(OpenedStream {
        response: resp,
        final_url,
        content_type,
        total_bytes,
        status,
        content_range_start: content_range.map(|(s, _)| s),
    })
}

pub(super) async fn fetch_small_bytes(
    url: &str,
    range_header: Option<&str>,
    accept: Option<&str>,
    max_bytes: usize,
    timeout_secs: u64,
    cancel: &AtomicBool,
) -> Result<(String, Option<String>, Vec<u8>), String> {
    let mut last_err = String::new();
    for attempt in 0..3 {
        check_cancelled(cancel)?;
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(250 * (attempt as u64 + 1))).await;
        }
        let mut opened = match open_download_stream(
            url,
            range_header,
            accept,
            timeout_secs,
            cancel,
        )
        .await
        {
            Ok(v) => v,
            Err(err) => {
                last_err = err;
                continue;
            }
        };
        if let Some(len) = opened.response.content_length() {
            if len as usize > max_bytes {
                return Err(i18n_err::key("error.extDownloadTooLarge"));
            }
        }
        let mut out = Vec::with_capacity(
            opened
                .response
                .content_length()
                .map(|n| (n as usize).min(max_bytes))
                .unwrap_or(64 * 1024),
        );
        let mut failed = false;
        loop {
            check_cancelled(cancel)?;
            match tokio::time::timeout(
                Duration::from_secs(CHUNK_TIMEOUT_SECS),
                opened.response.chunk(),
            )
            .await
            {
                Ok(Ok(Some(chunk))) => {
                    if out.len().saturating_add(chunk.len()) > max_bytes {
                        return Err(i18n_err::key("error.extDownloadTooLarge"));
                    }
                    out.extend_from_slice(&chunk);
                }
                Ok(Ok(None)) => break,
                Ok(Err(err)) => {
                    last_err = i18n_err::fmt1(
                        "error.extDownloadRequestFailed",
                        err_text(&err),
                    );
                    failed = true;
                    break;
                }
                Err(_) => {
                    last_err = i18n_err::key("error.extDownloadTimeout");
                    failed = true;
                    break;
                }
            }
        }
        if !failed {
            return Ok((opened.final_url, opened.content_type, out));
        }
    }
    Err(if last_err.is_empty() {
        i18n_err::key("error.extDownloadTimeout")
    } else {
        last_err
    })
}

pub(super) async fn download_direct_to_file<F>(
    url: &str,
    dest: &Path,
    cancel: &AtomicBool,
    hls_unwrap: Option<HlsUnwrapSpec>,
    decrypt: Option<(Arc<StreamDecryptPlan>, DecryptUrlRole)>,
    mut on_progress: F,
) -> Result<(u64, Option<String>), String>
where
    F: FnMut(u64, Option<u64>) + Send,
{
    check_cancelled(cancel)?;
    let plan = decrypt.as_ref().map(|(p, _)| Arc::clone(p));
    let requires_full_buffer = plan
        .as_ref()
        .is_some_and(|p| p.segment_bytes.is_some() && !p.is_range_compatible());

    if requires_full_buffer {
        let (_final_url, ctype, raw_bytes) = fetch_small_bytes(
            url,
            None,
            None,
            MAX_BUFFERED_TRANSFORM_BYTES,
            120,
            cancel,
        )
        .await?;
        let total = Some(raw_bytes.len() as u64);
        on_progress(raw_bytes.len() as u64, total);
        let (dec_bytes, dec_mime) = crate::media_decrypt::decode_and_decrypt_segment_async(
            url,
            ctype,
            raw_bytes,
            hls_unwrap,
            decrypt.as_ref(),
        )
        .await?;
        let mut f = File::create(dest)
            .await
            .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
        f.write_all(&dec_bytes)
            .await
            .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
        f.flush()
            .await
            .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
        return Ok((dec_bytes.len() as u64, Some(dec_mime)));
    }

    let seg_pipe = plan.as_ref().and_then(|p| p.segment_bytes.as_ref().map(Arc::clone));
    let mut file = File::create(dest)
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    let mut downloaded: u64 = 0;
    let mut total_bytes: Option<u64> = None;
    let mut content_type: Option<String> = None;
    let mut last_emit_at = Instant::now();
    let mut last_emit_bytes: u64 = 0;
    let mut wrapped_checked = hls_unwrap.is_none();

    for retry in 0..=MAX_DIRECT_RETRIES {
        check_cancelled(cancel)?;
        let range_hdr = if downloaded > 0 {
            Some(format!("bytes={downloaded}-"))
        } else {
            None
        };
        let mut opened = match open_download_stream(
            url,
            range_hdr.as_deref(),
            None,
            60,
            cancel,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => {
                if retry == MAX_DIRECT_RETRIES {
                    return Err(e);
                }
                tokio::time::sleep(Duration::from_millis(350 * (retry as u64 + 1))).await;
                continue;
            }
        };

        if content_type.is_none() {
            content_type = opened.content_type.clone();
        }
        if total_bytes.is_none() {
            total_bytes = opened.total_bytes;
        }

        if downloaded > 0 {
            if opened.status == StatusCode::OK {
                // Server ignored Range header; restart cleanly from offset 0.
                downloaded = 0;
                file.seek(SeekFrom::Start(0))
                    .await
                    .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
                file.set_len(0)
                    .await
                    .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
            } else if let Some(start) = opened.content_range_start {
                if start != downloaded {
                    downloaded = start;
                    file.seek(SeekFrom::Start(downloaded))
                        .await
                        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
                }
            }
        }

        let stream_err: Option<String>;
        loop {
            check_cancelled(cancel)?;
            match tokio::time::timeout(
                Duration::from_secs(CHUNK_TIMEOUT_SECS),
                opened.response.chunk(),
            )
            .await
            {
                Ok(Ok(Some(chunk))) => {
                    let mut buf = chunk.to_vec();
                    if !wrapped_checked && downloaded == 0 {
                        wrapped_checked = true;
                        if looks_like_wrapped_prefix(hls_unwrap, &buf) {
                            drop(file);
                            let (_final_url, ctype, raw_bytes) = fetch_small_bytes(
                                url,
                                None,
                                None,
                                MAX_BUFFERED_TRANSFORM_BYTES,
                                120,
                                cancel,
                            )
                            .await?;
                            let (dec_bytes, dec_mime) =
                                crate::media_decrypt::decode_and_decrypt_segment_async(
                                    url,
                                    ctype,
                                    raw_bytes,
                                    hls_unwrap,
                                    decrypt.as_ref(),
                                )
                                .await?;
                            let mut wf = File::create(dest).await.map_err(|e| {
                                i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string())
                            })?;
                            wf.write_all(&dec_bytes).await.map_err(|e| {
                                i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string())
                            })?;
                            wf.flush().await.map_err(|e| {
                                i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string())
                            })?;
                            on_progress(dec_bytes.len() as u64, Some(dec_bytes.len() as u64));
                            return Ok((dec_bytes.len() as u64, Some(dec_mime)));
                        }
                    }

                    if downloaded == 0 && content_type.as_deref().is_none_or(|c| c == "application/octet-stream") {
                        let sniffed = sniff_unwrapped_mime(&buf);
                        if sniffed != "application/octet-stream" {
                            content_type = Some(sniffed.to_string());
                        }
                    }

                    if let Some(ref pipe) = seg_pipe {
                        buf = transform_window_async(Arc::clone(pipe), downloaded, buf).await?;
                    }
                    file.write_all(&buf)
                        .await
                        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
                    downloaded = downloaded.saturating_add(buf.len() as u64);

                    if last_emit_at.elapsed().as_millis() >= PROGRESS_EMIT_INTERVAL_MS
                        || downloaded.saturating_sub(last_emit_bytes) >= PROGRESS_EMIT_DELTA_BYTES
                    {
                        last_emit_at = Instant::now();
                        last_emit_bytes = downloaded;
                        on_progress(downloaded, total_bytes);
                    }
                }
                Ok(Ok(None)) => {
                    stream_err = None;
                    break;
                }
                Ok(Err(err)) => {
                    stream_err = Some(i18n_err::fmt1(
                        "error.extDownloadRequestFailed",
                        err_text(&err),
                    ));
                    break;
                }
                Err(_) => {
                    stream_err = Some(i18n_err::key("error.extDownloadTimeout"));
                    break;
                }
            }
        }

        if stream_err.is_none() {
            break;
        }
        if retry == MAX_DIRECT_RETRIES {
            return Err(stream_err.unwrap_or_else(|| i18n_err::key("error.extDownloadTimeout")));
        }
        tokio::time::sleep(Duration::from_millis(400 * (retry as u64 + 1))).await;
    }

    file.flush()
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    drop(file);

    if let Some(p) = plan {
        if let Some(keyset) = p.mp4_cenc.as_ref() {
            let path = dest.to_path_buf();
            let stream_id = p.id;
            let keyset = Arc::clone(keyset);
            let cancelled = cancel.load(Ordering::Acquire);
            if cancelled {
                return Err(i18n_err::key("error.extDownloadCancelled"));
            }
            let decrypted = tokio::task::spawn_blocking(move || {
                decrypt_local_mp4_cenc_file(&path, stream_id, &keyset)
            })
            .await
            .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))??;
            if decrypted && content_type.as_deref().is_none_or(|c| c == "application/octet-stream") {
                content_type = Some("video/mp4".to_string());
            }
        }
    }

    on_progress(downloaded, total_bytes.or(Some(downloaded)));
    Ok((downloaded, content_type))
}

fn decrypt_local_mp4_cenc_file(
    path: &Path,
    stream_id: u64,
    keyset: &Mp4CencKeySet,
) -> Result<bool, String> {
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
    let file_len = file
        .metadata()
        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?
        .len();
    if file_len < 16 {
        return Ok(false);
    }

    let head_len = (file_len.min(512 * 1024)) as usize;
    let mut head = vec![0u8; head_len];
    file.read_exact(&mut head)
        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;

    let mut layout = inspect_top_level_boxes(&head, Some(file_len));
    let mut probe_offset = head_len as u64;
    while let TopLevelLayout::NeedMoreHead { next_offset } = layout {
        if next_offset <= probe_offset && head.len() >= 4 * 1024 * 1024 {
            break;
        }
        let target_end = file_len.min(probe_offset.max(next_offset).saturating_add(512 * 1024));
        if target_end <= head.len() as u64 || target_end > MAX_CENC_MOOV_BYTES as u64 * 2 {
            break;
        }
        let extra = (target_end - head.len() as u64) as usize;
        let old_len = head.len();
        head.resize(old_len + extra, 0);
        file.seek(SeekFrom::Start(old_len as u64))
            .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
        file.read_exact(&mut head[old_len..])
            .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
        probe_offset = head.len() as u64;
        layout = inspect_top_level_boxes(&head, Some(file_len));
    }

    let parsed = match layout {
        TopLevelLayout::MoovComplete {
            moov_start,
            moov_end,
        } => {
            let s = moov_start as usize;
            let e = moov_end as usize;
            parse_moov_in_region(&head[s..e], moov_start, keyset)?
        }
        TopLevelLayout::NeedMoovRange { start, end } => {
            let target_end = end
                .unwrap_or_else(|| start.saturating_add(MAX_CENC_MOOV_BYTES as u64))
                .min(file_len);
            if target_end <= start || target_end - start > MAX_CENC_MOOV_BYTES as u64 {
                return Err(i18n_err::fmt1(
                    "error.extDownloadDecryptDetail",
                    "MP4 moov box exceeds limit",
                ));
            }
            let len = (target_end - start) as usize;
            let mut moov_buf = vec![0u8; len];
            file.seek(SeekFrom::Start(start))
                .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
            file.read_exact(&mut moov_buf)
                .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
            parse_moov_in_region(&moov_buf, start, keyset)?
        }
        TopLevelLayout::Fragmented => {
            return decrypt_fragmented_mp4_file(&mut file, file_len, stream_id.max(1), keyset);
        }
        TopLevelLayout::NotMp4 | TopLevelLayout::NeedMoreHead { .. } => return Ok(false),
    };

    match parsed {
        ParsedMoov::Indexed(index) => decrypt_indexed_mp4_file(&mut file, file_len, &index),
        ParsedMoov::Fragmented { .. } => {
            decrypt_fragmented_mp4_file(&mut file, file_len, stream_id.max(1), keyset)
        }
    }
}

fn decrypt_indexed_mp4_file(
    file: &mut std::fs::File,
    file_len: u64,
    index: &Mp4CencIndex,
) -> Result<bool, String> {
    if index.is_passthrough() {
        return Ok(false);
    }
    const WIN_BYTES: u64 = 2 * 1024 * 1024;
    let mut cursor: u64 = 0;
    while cursor < file_len {
        let req_end = file_len
            .saturating_sub(1)
            .min(cursor.saturating_add(WIN_BYTES - 1));
        let (a_start, a_end) = if index.has_cbc() {
            let (s, e) = index.expand_cbc_window(cursor, req_end);
            (s, e.min(file_len - 1))
        } else {
            (cursor, req_end)
        };
        let len = (a_end - a_start + 1) as usize;
        let mut buf = vec![0u8; len];
        file.seek(SeekFrom::Start(a_start))
            .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
        file.read_exact(&mut buf)
            .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
        index.decrypt_window(a_start, &mut buf);
        let write_skip = (cursor.saturating_sub(a_start)) as usize;
        file.seek(SeekFrom::Start(cursor))
            .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
        file.write_all(&buf[write_skip..])
            .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
        cursor = a_end.saturating_add(1);
    }
    file.flush()
        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
    Ok(true)
}

fn read_box_header_at(file: &mut std::fs::File, offset: u64, file_len: u64) -> Result<Option<(u64, [u8; 4])>, String> {
    if offset + 8 > file_len {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
    let mut hdr = [0u8; 8];
    file.read_exact(&mut hdr)
        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
    let size32 = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
    let kind = [hdr[4], hdr[5], hdr[6], hdr[7]];
    let box_size = if size32 == 1 {
        if offset + 16 > file_len {
            return Ok(None);
        }
        let mut ext = [0u8; 8];
        file.read_exact(&mut ext)
            .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
        u64::from_be_bytes(ext)
    } else if size32 == 0 {
        file_len - offset
    } else {
        size32
    };
    if box_size < 8 || offset + box_size > file_len {
        return Ok(None);
    }
    Ok(Some((box_size, kind)))
}

fn decrypt_fragmented_mp4_file(
    file: &mut std::fs::File,
    file_len: u64,
    stream_id: u64,
    keyset: &Mp4CencKeySet,
) -> Result<bool, String> {
    let mut cursor: u64 = 0;
    let mut any_decrypted = false;
    while cursor < file_len {
        let Some((box_len, kind)) = read_box_header_at(file, cursor, file_len)? else {
            break;
        };
        if &kind == b"moov" {
            if box_len <= MAX_CENC_MOOV_BYTES as u64 {
                let mut buf = vec![0u8; box_len as usize];
                file.seek(SeekFrom::Start(cursor))
                    .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
                file.read_exact(&mut buf)
                    .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
                if decrypt_mp4_for_stream_in_place(stream_id, &mut buf, keyset)? {
                    any_decrypted = true;
                    file.seek(SeekFrom::Start(cursor))
                        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
                    file.write_all(&buf)
                        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
                }
            }
            cursor += box_len;
            continue;
        }
        if &kind == b"moof" {
            let mut span_len = box_len;
            if let Some((next_len, next_kind)) = read_box_header_at(file, cursor + box_len, file_len)? {
                if &next_kind == b"mdat" {
                    span_len = box_len.saturating_add(next_len);
                }
            }
            if span_len <= MAX_BUFFERED_TRANSFORM_BYTES as u64 {
                let mut buf = vec![0u8; span_len as usize];
                file.seek(SeekFrom::Start(cursor))
                    .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
                file.read_exact(&mut buf)
                    .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
                if decrypt_mp4_for_stream_in_place(stream_id, &mut buf, keyset)? {
                    any_decrypted = true;
                    file.seek(SeekFrom::Start(cursor))
                        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
                    file.write_all(&buf)
                        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
                }
            }
            cursor += span_len;
            continue;
        }
        cursor += box_len;
    }
    if any_decrypted {
        file.flush()
            .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", e.to_string()))?;
    }
    Ok(any_decrypted)
}
