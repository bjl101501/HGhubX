use crate::downloads::stream::{fetch_small_bytes, open_download_stream};
use crate::i18n_err;
use crate::media_decrypt::transform_playlist_if_needed;
use crate::media_range::rewrite_playlist_core_opts;
use crate::media_referer::{
    is_inline_media_url, lookup_stream_decrypt_with_role, resolve_inline_key,
    resolve_inline_playlist,
};
use crate::media_unwrap::{aes_128_cbc_decrypt, decode_playlist_response, find_ts_sync_offset};
use crate::net::{err_text, redact_error_proxy_auth};
use crate::source::manifest::HlsUnwrapSpec;
use percent_encoding::percent_decode_str;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::fs::File;
use tokio::io::AsyncWriteExt;
use tokio::task::JoinSet;

const DL_REWRITE_PREFIX: &str = "hg-dl://local";
const MAX_PLAYLIST_BYTES: usize = 16 * 1024 * 1024;
const MAX_MASTER_DEPTH: usize = 4;
const HLS_CONCURRENCY: usize = 4;
const HLS_MAX_REORDER_WINDOW: usize = 12;
const SEGMENT_RETRIES: usize = 3;
const SEGMENT_TIMEOUT_SECS: u64 = 45;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum HlsContainer {
    MpegTs,
    Fmp4,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ByteRange {
    len: u64,
    offset: Option<u64>,
}

#[derive(Clone, Debug)]
struct HlsKeySpec {
    uri: String,
    iv: Option<[u8; 16]>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct InitMapSpec {
    uri: String,
    byterange: Option<(u64, u64)>,
}

#[derive(Clone, Debug)]
struct HlsSegment {
    index: usize,
    media_sequence: u64,
    uri: String,
    byterange: Option<(u64, u64)>,
    key: Option<HlsKeySpec>,
    map_index: Option<usize>,
}

pub(super) struct ResolvedHlsTrack {
    pub(super) segments_count: usize,
    maps: Vec<InitMapSpec>,
    segments: Vec<HlsSegment>,
}

pub(super) struct ResolvedHlsPlan {
    pub(super) video: ResolvedHlsTrack,
    pub(super) audio: Option<ResolvedHlsTrack>,
}

pub(super) struct DownloadedHlsTrack {
    pub(super) bytes_written: u64,
    pub(super) container: HlsContainer,
}

fn check_cancelled(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Acquire) {
        Err(i18n_err::key("error.extDownloadCancelled"))
    } else {
        Ok(())
    }
}

fn decode_rewritten_uri(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix(DL_REWRITE_PREFIX) {
        if let Some(encoded) = rest.strip_prefix("/seg?u=").or_else(|| rest.strip_prefix("/hls?u=")) {
            return percent_decode_str(encoded).decode_utf8_lossy().into_owned();
        }
    }
    trimmed.to_string()
}

fn parse_hls_attrs(raw: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i] == b',' || bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let key_start = i;
        while i < bytes.len() && bytes[i] != b'=' && bytes[i] != b',' {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            while i < bytes.len() && bytes[i] != b',' {
                i += 1;
            }
            continue;
        }
        let key = raw[key_start..i].trim().to_ascii_uppercase();
        i += 1; // '='
        let val = if i < bytes.len() && bytes[i] == b'"' {
            i += 1;
            let v_start = i;
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
            let v = raw[v_start..i].to_string();
            if i < bytes.len() && bytes[i] == b'"' {
                i += 1;
            }
            v
        } else {
            let v_start = i;
            while i < bytes.len() && bytes[i] != b',' {
                i += 1;
            }
            raw[v_start..i].trim().to_string()
        };
        out.push((key, val));
    }
    out
}

fn parse_hex_iv(raw: &str) -> Option<[u8; 16]> {
    let s = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .unwrap_or(raw.trim());
    if s.is_empty() || s.len() > 32 {
        return None;
    }
    let padded = format!("{s:0>32}");
    let mut out = [0u8; 16];
    for (idx, chunk) in padded.as_bytes().chunks_exact(2).enumerate() {
        let hex_str = std::str::from_utf8(chunk).ok()?;
        out[idx] = u8::from_str_radix(hex_str, 16).ok()?;
    }
    Some(out)
}

fn parse_byterange_str(raw: &str) -> Option<ByteRange> {
    let s = raw.trim().trim_matches('"');
    if let Some((len_s, off_s)) = s.split_once('@') {
        let len = len_s.trim().parse::<u64>().ok()?;
        let offset = off_s.trim().parse::<u64>().ok()?;
        if len == 0 {
            return None;
        }
        Some(ByteRange {
            len,
            offset: Some(offset),
        })
    } else {
        let len = s.parse::<u64>().ok()?;
        if len == 0 {
            return None;
        }
        Some(ByteRange { len, offset: None })
    }
}

fn resolve_byterange(spec: ByteRange, running_end: &mut HashMap<String, u64>, uri: &str) -> (u64, u64) {
    let start = match spec.offset {
        Some(off) => off,
        None => *running_end.get(uri).unwrap_or(&0),
    };
    let end = start.saturating_add(spec.len).saturating_sub(1);
    running_end.insert(uri.to_string(), end.saturating_add(1));
    (start, end)
}

async fn fetch_normalized_playlist(
    url: &str,
    hls_unwrap: Option<HlsUnwrapSpec>,
    cancel: &AtomicBool,
) -> Result<String, String> {
    check_cancelled(cancel)?;
    let (final_url, ctype, raw_bytes) = if is_inline_media_url(url) {
        let Some((body, mime)) = resolve_inline_playlist(url) else {
            return Err(i18n_err::key("error.extDownloadPlaylistFailed"));
        };
        (url.to_string(), mime, body.as_bytes().to_vec())
    } else {
        fetch_small_bytes(
            url,
            None,
            Some("application/vnd.apple.mpegurl, application/x-mpegurl, */*"),
            MAX_PLAYLIST_BYTES,
            30,
            cancel,
        )
        .await?
    };

    let decoded_text = decode_playlist_response(&final_url, ctype.as_deref(), raw_bytes, hls_unwrap)
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadPlaylistParse", redact_error_proxy_auth(&e)))?;
    let transformed = transform_playlist_if_needed(&final_url, decoded_text.into_bytes())
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadPlaylistParse", redact_error_proxy_auth(&e)))?;
    let text = String::from_utf8(transformed)
        .map_err(|_| i18n_err::key("error.extDownloadPlaylistFailed"))?;
    if !text.contains("#EXTM3U") && !text.contains("#EXTINF") && !text.contains("#EXT-X-STREAM-INF") {
        return Err(i18n_err::key("error.extDownloadPlaylistFailed"));
    }

    Ok(rewrite_playlist_core_opts(
        url,
        &final_url,
        &text,
        DL_REWRITE_PREFIX,
        true,
        false,
        true,
    ))
}

#[derive(Default)]
struct VariantCandidate {
    bandwidth: u64,
    height: u32,
    audio_group: Option<String>,
    uri: String,
}

#[derive(Default)]
struct AudioRendition {
    group_id: String,
    is_default: bool,
    autoselect: bool,
    uri: String,
}

fn parse_target_height(raw: &str) -> Option<u32> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower == "4k" || lower.contains("2160") {
        return Some(2160);
    }
    if lower == "2k" || lower.contains("1440") {
        return Some(1440);
    }
    let mut digits = String::new();
    let mut best: Option<u32> = None;
    for ch in lower.chars() {
        if ch.is_ascii_digit() {
            digits.push(ch);
        } else if !digits.is_empty() {
            if let Ok(v) = digits.parse::<u32>() {
                if (144..=4320).contains(&v) {
                    best = Some(v);
                }
            }
            digits.clear();
        }
    }
    if !digits.is_empty() {
        if let Ok(v) = digits.parse::<u32>() {
            if (144..=4320).contains(&v) {
                best = Some(v);
            }
        }
    }
    best
}

fn pick_best_master_uris(
    playlist_text: &str,
    prefer_quality: Option<&str>,
) -> Option<(String, Option<String>)> {
    let mut variants: Vec<VariantCandidate> = Vec::new();
    let mut audios: Vec<AudioRendition> = Vec::new();
    let mut pending_variant: Option<VariantCandidate> = None;

    for raw in playlist_text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(attr_str) = line.strip_prefix("#EXT-X-MEDIA:") {
            let attrs = parse_hls_attrs(attr_str);
            let mut media_type = String::new();
            let mut group_id = String::new();
            let mut uri = String::new();
            let mut is_default = false;
            let mut autoselect = false;
            for (k, v) in attrs {
                match k.as_str() {
                    "TYPE" => media_type = v.to_ascii_uppercase(),
                    "GROUP-ID" => group_id = v,
                    "URI" => uri = decode_rewritten_uri(&v),
                    "DEFAULT" => is_default = v.eq_ignore_ascii_case("YES"),
                    "AUTOSELECT" => autoselect = v.eq_ignore_ascii_case("YES"),
                    _ => {}
                }
            }
            if media_type == "AUDIO" && !uri.is_empty() {
                audios.push(AudioRendition {
                    group_id,
                    is_default,
                    autoselect,
                    uri,
                });
            }
            continue;
        }
        if let Some(attr_str) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            let attrs = parse_hls_attrs(attr_str);
            let mut cand = VariantCandidate::default();
            for (k, v) in attrs {
                match k.as_str() {
                    "BANDWIDTH" => {
                        cand.bandwidth = v.parse::<u64>().unwrap_or(0);
                    }
                    "AVERAGE-BANDWIDTH" if cand.bandwidth == 0 => {
                        cand.bandwidth = v.parse::<u64>().unwrap_or(0);
                    }
                    "RESOLUTION" => {
                        if let Some((_w, h)) = v.split_once('x').or_else(|| v.split_once('X')) {
                            cand.height = h.trim().parse::<u32>().unwrap_or(0);
                        }
                    }
                    "AUDIO" => {
                        if !v.is_empty() {
                            cand.audio_group = Some(v);
                        }
                    }
                    _ => {}
                }
            }
            pending_variant = Some(cand);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some(mut cand) = pending_variant.take() {
            cand.uri = decode_rewritten_uri(line);
            if !cand.uri.is_empty() {
                variants.push(cand);
            }
        }
    }

    if variants.is_empty() {
        return None;
    }

    let q_lower = prefer_quality
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    if q_lower.as_deref() == Some("lowest") {
        variants.sort_by(|a, b| {
            let ah = if a.height > 0 { a.height } else { u32::MAX };
            let bh = if b.height > 0 { b.height } else { u32::MAX };
            let ab = if a.bandwidth > 0 { a.bandwidth } else { u64::MAX };
            let bb = if b.bandwidth > 0 { b.bandwidth } else { u64::MAX };
            ah.cmp(&bh).then_with(|| ab.cmp(&bb))
        });
    } else if let Some(target_h) = q_lower.as_deref().and_then(parse_target_height) {
        let has_heights = variants.iter().any(|v| v.height > 0);
        if has_heights {
            variants.sort_by(|a, b| {
                let da = if a.height > 0 {
                    (a.height as i64 - target_h as i64).abs()
                } else {
                    i64::MAX
                };
                let db = if b.height > 0 {
                    (b.height as i64 - target_h as i64).abs()
                } else {
                    i64::MAX
                };
                da.cmp(&db).then_with(|| b.bandwidth.cmp(&a.bandwidth))
            });
        } else {
            variants.sort_by(|a, b| b.bandwidth.cmp(&a.bandwidth));
        }
    } else {
        variants.sort_by(|a, b| {
            b.height
                .cmp(&a.height)
                .then_with(|| b.bandwidth.cmp(&a.bandwidth))
        });
    }
    let best = &variants[0];
    let audio_uri = best
        .audio_group
        .as_ref()
        .and_then(|group| {
            audios
                .iter()
                .filter(|a| &a.group_id == group)
                .max_by_key(|a| (a.is_default, a.autoselect))
                .map(|a| a.uri.clone())
        })
        .or_else(|| {
            audios
                .iter()
                .max_by_key(|a| (a.is_default, a.autoselect))
                .map(|a| a.uri.clone())
        })
        .filter(|u| !u.is_empty() && u != &best.uri);

    Some((best.uri.clone(), audio_uri))
}

fn parse_media_track(playlist_text: &str) -> Result<ResolvedHlsTrack, String> {
    let mut maps: Vec<InitMapSpec> = Vec::new();
    let mut segments: Vec<HlsSegment> = Vec::new();
    let mut current_key: Option<HlsKeySpec> = None;
    let mut current_map: Option<usize> = None;
    let mut media_sequence: u64 = 0;
    let mut pending_byterange: Option<ByteRange> = None;
    let mut in_segment = false;
    let mut running_end: HashMap<String, u64> = HashMap::new();
    let mut map_running_end: HashMap<String, u64> = HashMap::new();

    for raw in playlist_text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(seq_str) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            media_sequence = seq_str.trim().parse::<u64>().unwrap_or(0);
            continue;
        }
        if let Some(attr_str) = line.strip_prefix("#EXT-X-KEY:") {
            let attrs = parse_hls_attrs(attr_str);
            let mut method = String::new();
            let mut uri = String::new();
            let mut iv = None;
            for (k, v) in attrs {
                match k.as_str() {
                    "METHOD" => method = v.to_ascii_uppercase(),
                    "URI" => uri = decode_rewritten_uri(&v),
                    "IV" => iv = parse_hex_iv(&v),
                    _ => {}
                }
            }
            if method == "NONE" || method.is_empty() {
                current_key = None;
            } else if method == "AES-128" {
                if uri.is_empty() {
                    return Err(i18n_err::key("error.extDownloadPlaylistFailed"));
                }
                current_key = Some(HlsKeySpec { uri, iv });
            } else {
                return Err(i18n_err::key("error.extDownloadDrmUnsupported"));
            }
            continue;
        }
        if let Some(attr_str) = line.strip_prefix("#EXT-X-MAP:") {
            let attrs = parse_hls_attrs(attr_str);
            let mut uri = String::new();
            let mut range_spec = None;
            for (k, v) in attrs {
                match k.as_str() {
                    "URI" => uri = decode_rewritten_uri(&v),
                    "BYTERANGE" => range_spec = parse_byterange_str(&v),
                    _ => {}
                }
            }
            if !uri.is_empty() {
                let byterange =
                    range_spec.map(|r| resolve_byterange(r, &mut map_running_end, &uri));
                let spec = InitMapSpec { uri, byterange };
                if let Some(existing_idx) = maps.iter().position(|m| m == &spec) {
                    current_map = Some(existing_idx);
                } else {
                    maps.push(spec);
                    current_map = Some(maps.len() - 1);
                }
            }
            continue;
        }
        if let Some(range_str) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            pending_byterange = parse_byterange_str(range_str);
            continue;
        }
        if line.starts_with("#EXTINF:") {
            in_segment = true;
            continue;
        }
        if line.starts_with('#') {
            continue;
        }

        if in_segment || pending_byterange.is_some() {
            in_segment = false;
            let uri = decode_rewritten_uri(line);
            let byterange = pending_byterange
                .take()
                .map(|r| resolve_byterange(r, &mut running_end, &uri));
            if uri.is_empty() {
                continue;
            }
            let index = segments.len();
            segments.push(HlsSegment {
                index,
                media_sequence: media_sequence.saturating_add(index as u64),
                uri,
                byterange,
                key: current_key.clone(),
                map_index: current_map,
            });
        }
    }

    if segments.is_empty() {
        return Err(i18n_err::key("error.extDownloadNoSegments"));
    }

    let segments_count = segments.len();
    Ok(ResolvedHlsTrack {
        segments_count,
        maps,
        segments,
    })
}

fn resolve_media_track_box<'a>(
    url: &'a str,
    hls_unwrap: Option<HlsUnwrapSpec>,
    prefer_quality: Option<&'a str>,
    cancel: &'a AtomicBool,
    depth: usize,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<ResolvedHlsTrack, String>> + Send + 'a>>
{
    Box::pin(async move {
        if depth >= MAX_MASTER_DEPTH {
            return Err(i18n_err::key("error.extDownloadPlaylistFailed"));
        }
        let normalized = fetch_normalized_playlist(url, hls_unwrap, cancel).await?;
        if let Some((variant_uri, _)) = pick_best_master_uris(&normalized, prefer_quality) {
            return resolve_media_track_box(&variant_uri, hls_unwrap, prefer_quality, cancel, depth + 1).await;
        }
        parse_media_track(&normalized)
    })
}

pub(super) async fn resolve_hls_playlist(
    url: &str,
    hls_unwrap: Option<HlsUnwrapSpec>,
    prefer_quality: Option<&str>,
    cancel: &AtomicBool,
) -> Result<ResolvedHlsPlan, String> {
    let mut current_url = url.to_string();
    let mut selected_audio_url: Option<String> = None;

    for depth in 0..=MAX_MASTER_DEPTH {
        if depth == MAX_MASTER_DEPTH {
            return Err(i18n_err::key("error.extDownloadPlaylistFailed"));
        }
        let normalized = fetch_normalized_playlist(&current_url, hls_unwrap, cancel).await?;
        if let Some((variant_uri, audio_uri)) = pick_best_master_uris(&normalized, prefer_quality) {
            current_url = variant_uri;
            if selected_audio_url.is_none() {
                selected_audio_url = audio_uri;
            }
            continue;
        }
        let video = parse_media_track(&normalized)?;
        let audio = match selected_audio_url {
            Some(ref audio_url) => resolve_media_track_box(audio_url, hls_unwrap, prefer_quality, cancel, 0)
                .await
                .ok(),
            None => None,
        };
        return Ok(ResolvedHlsPlan { video, audio });
    }

    Err(i18n_err::key("error.extDownloadPlaylistFailed"))
}

fn format_range_hdr(range: Option<(u64, u64)>) -> Option<String> {
    range.map(|(start, end)| format!("bytes={start}-{end}"))
}

async fn fetch_segment_raw_bytes(
    uri: &str,
    byterange: Option<(u64, u64)>,
    cancel: &AtomicBool,
) -> Result<(Option<String>, Vec<u8>), String> {
    let range_hdr = format_range_hdr(byterange);
    let mut last_err = String::new();
    for attempt in 0..SEGMENT_RETRIES {
        check_cancelled(cancel)?;
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(250 * (attempt as u64 + 1))).await;
        }
        let mut opened = match open_download_stream(
            uri,
            range_hdr.as_deref(),
            None,
            SEGMENT_TIMEOUT_SECS,
            cancel,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => {
                last_err = e;
                continue;
            }
        };
        let mut buf = Vec::with_capacity(
            opened
                .response
                .content_length()
                .map(|n| (n as usize).min(64 * 1024 * 1024))
                .unwrap_or(256 * 1024),
        );
        let mut err_msg: Option<String> = None;
        loop {
            check_cancelled(cancel)?;
            match tokio::time::timeout(
                Duration::from_secs(SEGMENT_TIMEOUT_SECS),
                opened.response.chunk(),
            )
            .await
            {
                Ok(Ok(Some(chunk))) => {
                    if buf.len().saturating_add(chunk.len()) > 128 * 1024 * 1024 {
                        return Err(i18n_err::key("error.extDownloadTooLarge"));
                    }
                    buf.extend_from_slice(&chunk);
                }
                Ok(Ok(None)) => break,
                Ok(Err(e)) => {
                    err_msg = Some(i18n_err::fmt1(
                        "error.extDownloadRequestFailed",
                        err_text(&e),
                    ));
                    break;
                }
                Err(_) => {
                    err_msg = Some(i18n_err::key("error.extDownloadTimeout"));
                    break;
                }
            }
        }
        if let Some(err) = err_msg {
            last_err = err;
            continue;
        }
        return Ok((opened.content_type, buf));
    }
    Err(if last_err.is_empty() {
        i18n_err::key("error.extDownloadTimeout")
    } else {
        last_err
    })
}

async fn fetch_aes_key(uri: &str, cancel: &AtomicBool) -> Result<[u8; 16], String> {
    check_cancelled(cancel)?;
    let raw = if is_inline_media_url(uri) {
        let Some(k) = resolve_inline_key(uri) else {
            return Err(i18n_err::key("error.extDownloadKeyFailed"));
        };
        k.as_ref().clone()
    } else {
        let (_final, _ctype, bytes) = fetch_small_bytes(uri, None, None, 4096, 20, cancel).await?;
        bytes
    };
    if raw.len() != 16 {
        return Err(i18n_err::key("error.extDownloadKeyFailed"));
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&raw);
    Ok(out)
}

fn sniff_segment_container(bytes: &[u8]) -> HlsContainer {
    if bytes.len() >= 8 && matches!(&bytes[4..8], b"ftyp" | b"moov" | b"styp" | b"moof" | b"sidx" | b"mdat") {
        return HlsContainer::Fmp4;
    }
    if find_ts_sync_offset(bytes, 4096).is_some() {
        return HlsContainer::MpegTs;
    }
    HlsContainer::Unknown
}

fn align_ts_segment_slice(bytes: &[u8]) -> &[u8] {
    const TS_PKT: usize = 188;
    if bytes.len() < TS_PKT {
        return bytes;
    }
    if bytes[0] == 0x47 && bytes.len() % TS_PKT == 0 {
        if bytes.len() < TS_PKT * 2 || bytes[TS_PKT] == 0x47 {
            return bytes;
        }
    }
    let Some(off) = find_ts_sync_offset(bytes, 65_536) else {
        return bytes;
    };
    let rem = bytes.len().saturating_sub(off);
    let aligned_len = rem - (rem % TS_PKT);
    if aligned_len >= TS_PKT {
        &bytes[off..off + aligned_len]
    } else {
        bytes
    }
}

fn sequence_iv(seq: u64) -> [u8; 16] {
    let mut iv = [0u8; 16];
    iv[8..16].copy_from_slice(&seq.to_be_bytes());
    iv
}

async fn download_and_decode_segment(
    seg: HlsSegment,
    key_bytes: Option<[u8; 16]>,
    hls_unwrap: Option<HlsUnwrapSpec>,
    cancel: Arc<AtomicBool>,
) -> Result<(usize, Option<usize>, Vec<u8>), String> {
    let (ctype, raw_bytes) = fetch_segment_raw_bytes(&seg.uri, seg.byterange, &cancel).await?;
    let mut data = if let Some(k) = key_bytes {
        let iv = seg.key.as_ref().and_then(|spec| spec.iv).unwrap_or_else(|| sequence_iv(seg.media_sequence));
        aes_128_cbc_decrypt(raw_bytes, &k, &iv)
            .ok_or_else(|| i18n_err::key("error.extDownloadDecryptFailed"))?
    } else {
        raw_bytes
    };

    let decrypt = lookup_stream_decrypt_with_role(&seg.uri);
    let (decoded, _mime) = crate::media_decrypt::decode_and_decrypt_segment_async(
        &seg.uri,
        ctype,
        std::mem::take(&mut data),
        hls_unwrap,
        decrypt.as_ref(),
    )
    .await
    .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", redact_error_proxy_auth(&e)))?;

    Ok((seg.index, seg.map_index, decoded))
}

pub(super) async fn download_hls_track_to_file<F>(
    track: &ResolvedHlsTrack,
    dest: &Path,
    hls_unwrap: Option<HlsUnwrapSpec>,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> Result<DownloadedHlsTrack, String>
where
    F: FnMut(usize, usize, u64) + Send,
{
    check_cancelled(&cancel)?;
    let total_segs = track.segments.len();

    // 1. Pre-fetch all distinct AES-128 keys
    let mut keys: HashMap<String, [u8; 16]> = HashMap::new();
    for seg in &track.segments {
        if let Some(ref key_spec) = seg.key {
            if !keys.contains_key(&key_spec.uri) {
                let k = fetch_aes_key(&key_spec.uri, &cancel).await?;
                keys.insert(key_spec.uri.clone(), k);
            }
        }
    }

    // 2. Pre-fetch and decode any `#EXT-X-MAP` init segments (caches CENC track metadata if needed)
    let mut map_blobs: Vec<Vec<u8>> = Vec::with_capacity(track.maps.len());
    for map_spec in &track.maps {
        check_cancelled(&cancel)?;
        let (ctype, raw_bytes) =
            fetch_segment_raw_bytes(&map_spec.uri, map_spec.byterange, &cancel).await?;
        let decrypt = lookup_stream_decrypt_with_role(&map_spec.uri);
        let (decoded, _mime) = crate::media_decrypt::decode_and_decrypt_segment_async(
            &map_spec.uri,
            ctype,
            raw_bytes,
            hls_unwrap,
            decrypt.as_ref(),
        )
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadDecryptDetail", redact_error_proxy_auth(&e)))?;
        map_blobs.push(decoded);
    }

    // 3. Stream-download segments with bounded concurrency & ordered flush
    let mut out_file = File::create(dest)
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    let mut bytes_written: u64 = 0;
    let mut written_map: Option<usize> = None;
    let mut container = if map_blobs.is_empty() {
        HlsContainer::Unknown
    } else {
        HlsContainer::Fmp4
    };

    let mut next_dispatch: usize = 0;
    let mut next_write: usize = 0;
    let mut completed_count: usize = 0;
    let mut ready_buf: BTreeMap<usize, (Option<usize>, Vec<u8>)> = BTreeMap::new();
    let mut join_set: JoinSet<Result<(usize, Option<usize>, Vec<u8>), String>> = JoinSet::new();
    let mut last_emit = Instant::now();

    while next_write < total_segs {
        check_cancelled(&cancel)?;
        while next_dispatch < total_segs
            && join_set.len() < HLS_CONCURRENCY
            && (next_dispatch - next_write) < HLS_MAX_REORDER_WINDOW
        {
            let seg = track.segments[next_dispatch].clone();
            let key_bytes = seg.key.as_ref().and_then(|k| keys.get(&k.uri).copied());
            let cancel_c = Arc::clone(&cancel);
            join_set.spawn(async move {
                download_and_decode_segment(seg, key_bytes, hls_unwrap, cancel_c).await
            });
            next_dispatch += 1;
        }

        let Some(res) = join_set.join_next().await else {
            break;
        };
        let (idx, map_idx, data) = res
            .map_err(|e| i18n_err::fmt1("error.extDownloadRequestFailed", e.to_string()))??;
        completed_count += 1;
        ready_buf.insert(idx, (map_idx, data));

        while let Some((map_idx, seg_bytes)) = ready_buf.remove(&next_write) {
            if let Some(m_idx) = map_idx {
                if written_map.is_none() {
                    if let Some(init_bytes) = map_blobs.get(m_idx) {
                        out_file.write_all(init_bytes).await.map_err(|e| {
                            i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string())
                        })?;
                        bytes_written = bytes_written.saturating_add(init_bytes.len() as u64);
                        written_map = Some(m_idx);
                    }
                }
            }
            if container == HlsContainer::Unknown && !seg_bytes.is_empty() {
                container = sniff_segment_container(&seg_bytes);
            }
            let write_slice: &[u8] = if container == HlsContainer::MpegTs {
                align_ts_segment_slice(&seg_bytes)
            } else {
                &seg_bytes
            };
            out_file
                .write_all(write_slice)
                .await
                .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
            bytes_written = bytes_written.saturating_add(write_slice.len() as u64);
            next_write += 1;
        }

        if last_emit.elapsed().as_millis() >= 150 || completed_count == total_segs {
            last_emit = Instant::now();
            on_progress(completed_count, total_segs, bytes_written);
        }
    }

    out_file
        .flush()
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;

    Ok(DownloadedHlsTrack {
        bytes_written,
        container,
    })
}
