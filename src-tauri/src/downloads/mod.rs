mod hls;
mod merge;
mod stream;

use crate::api::Api;
use crate::i18n_err;
use crate::media_referer::{
    is_inline_playlist_url, lookup_stream_decrypt_with_role, register_play_info_media,
};
use crate::net::redact_error_proxy_auth;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Notify;

#[cfg(all(desktop, not(target_env = "ohos")))]
use tauri_plugin_opener::OpenerExt;

const SETTINGS_FILE: &str = "ext_downloads_settings.json";
const HISTORY_FILE: &str = "ext_downloads_history.json";
const CACHE_SUBDIR: &str = "cache";
const MAX_HISTORY_TASKS: usize = 80;
const PROGRESS_EMIT_MIN_MS: u128 = 160;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadEpisodeInput {
    pub ep: u32,
    pub title: Option<String>,
    pub stream_url: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadStartRequest {
    pub video_id: i64,
    pub title: String,
    pub merge_episodes: bool,
    pub episodes: Vec<DownloadEpisodeInput>,
    #[serde(default)]
    pub prefer_hevc: bool,
    pub prefer_quality: Option<String>,
    #[serde(default)]
    pub episode_range_label: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DownloadTaskStatus {
    Queued,
    Downloading,
    Merging,
    AwaitingTranscode,
    Transcoding,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTaskSnapshot {
    pub id: String,
    pub title: String,
    pub video_id: i64,
    pub status: DownloadTaskStatus,
    pub merge_episodes: bool,
    pub total_episodes: usize,
    pub completed_episodes: usize,
    #[serde(default)]
    pub episode_range_label: Option<String>,
    pub current_episode_ep: Option<u32>,
    pub current_episode_title: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub segment_done: usize,
    pub segment_total: usize,
    pub progress: f64,
    pub output_path: Option<String>,
    pub output_is_dir: bool,
    pub merge_fallback_reason: Option<String>,
    #[serde(default)]
    pub transcode_prompt: Option<merge::TranscodePlan>,
    pub used_ffmpeg: bool,
    pub error: Option<String>,
    pub created_at_ms: u64,
    pub finished_at_ms: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSettings {
    pub download_dir: String,
    pub cache_dir: String,
    pub keep_episode_cache: bool,
    pub ffmpeg_custom_path: String,
    pub ffmpeg_available: bool,
    pub ffmpeg_resolved_path: Option<String>,
    pub ffmpeg_source: String,
    pub reveal_supported: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSettingsUpdate {
    pub download_dir: String,
    #[serde(default)]
    pub ffmpeg_custom_path: Option<String>,
    #[serde(default)]
    pub keep_episode_cache: Option<bool>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSettings {
    download_dir: Option<String>,
    ffmpeg_custom_path: Option<String>,
    keep_episode_cache: Option<bool>,
}

struct ActiveJob {
    request: DownloadStartRequest,
    token: Option<String>,
    cancel: Arc<AtomicBool>,
}

struct PendingTranscodeJob {
    episode_files: Vec<PathBuf>,
    work_dir: PathBuf,
    out_stem: PathBuf,
    fallback_dir: PathBuf,
    ffmpeg_path: PathBuf,
    plan: merge::TranscodePlan,
    total_eps: usize,
    cancel: Arc<AtomicBool>,
}

struct DownloadManagerState {
    data_dir: Option<PathBuf>,
    default_download_dir: Option<PathBuf>,
    custom_download_dir: Option<String>,
    custom_ffmpeg_path: Option<String>,
    keep_episode_cache: bool,
    tasks: HashMap<String, DownloadTaskSnapshot>,
    order: Vec<String>,
    queue: VecDeque<String>,
    jobs: HashMap<String, ActiveJob>,
    pending_transcodes: HashMap<String, PendingTranscodeJob>,
    transcode_cancels: HashMap<String, Arc<AtomicBool>>,
    worker_started: bool,
    shutting_down: bool,
    seq: u64,
}

impl DownloadManagerState {
    fn new() -> Self {
        Self {
            data_dir: None,
            default_download_dir: None,
            custom_download_dir: None,
            custom_ffmpeg_path: None,
            keep_episode_cache: true,
            tasks: HashMap::new(),
            order: Vec::new(),
            queue: VecDeque::new(),
            jobs: HashMap::new(),
            pending_transcodes: HashMap::new(),
            transcode_cancels: HashMap::new(),
            worker_started: false,
            shutting_down: false,
            seq: 1,
        }
    }
}

static STATE: Lazy<Mutex<DownloadManagerState>> = Lazy::new(|| Mutex::new(DownloadManagerState::new()));
static WORKER_NOTIFY: Lazy<Notify> = Lazy::new(Notify::new);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn lock_state() -> std::sync::MutexGuard<'static, DownloadManagerState> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

fn default_dir_candidates(data_dir: Option<&Path>) -> PathBuf {
    #[cfg(desktop)]
    {
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            let dl = PathBuf::from(home).join("Downloads").join("HGhubX");
            return dl;
        }
    }
    data_dir
        .map(|d| d.join("downloads"))
        .unwrap_or_else(|| std::env::temp_dir().join("HGhubX-downloads"))
}

pub fn bind(app_data_dir: &Path) {
    let settings_path = app_data_dir.join(SETTINGS_FILE);
    let history_path = app_data_dir.join(HISTORY_FILE);
    let loaded_settings: PersistedSettings = fs::read(&settings_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let mut loaded_tasks: Vec<DownloadTaskSnapshot> = fs::read(&history_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();

    let interrupted_err = i18n_err::key("error.extDownloadInterrupted");
    for task in &mut loaded_tasks {
        if matches!(
            task.status,
            DownloadTaskStatus::Queued
                | DownloadTaskStatus::Downloading
                | DownloadTaskStatus::Merging
                | DownloadTaskStatus::AwaitingTranscode
                | DownloadTaskStatus::Transcoding
        ) {
            task.status = DownloadTaskStatus::Cancelled;
            task.transcode_prompt = None;
            task.error = Some(interrupted_err.clone());
            task.finished_at_ms = Some(now_ms());
        }
    }

    let mut st = lock_state();
    st.data_dir = Some(app_data_dir.to_path_buf());
    if st.default_download_dir.is_none() {
        st.default_download_dir = Some(default_dir_candidates(Some(app_data_dir)));
    }
    st.custom_download_dir = loaded_settings
        .download_dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    st.custom_ffmpeg_path = loaded_settings
        .ffmpeg_custom_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    st.keep_episode_cache = loaded_settings.keep_episode_cache.unwrap_or(true);
    st.tasks.clear();
    st.order.clear();
    for task in loaded_tasks.into_iter().take(MAX_HISTORY_TASKS) {
        st.order.push(task.id.clone());
        st.tasks.insert(task.id.clone(), task);
    }
    cleanup_stale_work_dirs(&resolve_download_dir_locked(&st));
}

fn cleanup_stale_work_dirs(base_dir: &Path) {
    // Only clean legacy hidden `.hgdl-work-*` temp folders; never auto-delete the fixed `cache/` directory.
    let Ok(entries) = fs::read_dir(base_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if let Some(s) = name.to_str() {
            if s.starts_with(".hgdl-work-") && entry.path().is_dir() {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
}

pub fn cancel_all() {
    let mut st = lock_state();
    st.shutting_down = true;
    for job in st.jobs.values() {
        job.cancel.store(true, Ordering::Release);
    }
    for pending in st.pending_transcodes.values() {
        pending.cancel.store(true, Ordering::Release);
    }
    st.pending_transcodes.clear();
    for flag in st.transcode_cancels.values() {
        flag.store(true, Ordering::Release);
    }
    let ts = now_ms();
    let msg = i18n_err::key("error.extDownloadCancelled");
    let mut changed = false;
    for task in st.tasks.values_mut() {
        if matches!(
            task.status,
            DownloadTaskStatus::Queued
                | DownloadTaskStatus::Downloading
                | DownloadTaskStatus::Merging
                | DownloadTaskStatus::AwaitingTranscode
                | DownloadTaskStatus::Transcoding
        ) {
            task.status = DownloadTaskStatus::Cancelled;
            task.transcode_prompt = None;
            task.error = Some(msg.clone());
            task.finished_at_ms = Some(ts);
            changed = true;
        }
    }
    if changed {
        persist_history_locked(&st);
    }
    WORKER_NOTIFY.notify_waiters();
}

fn resolve_download_dir_locked(st: &DownloadManagerState) -> PathBuf {
    if let Some(ref custom) = st.custom_download_dir {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Some(ref def) = st.default_download_dir {
        return def.clone();
    }
    default_dir_candidates(st.data_dir.as_deref())
}

fn resolve_cache_dir(download_dir: &Path) -> PathBuf {
    download_dir.join(CACHE_SUBDIR)
}

fn build_settings_snapshot(
    download_dir: &Path,
    keep_episode_cache: bool,
    custom_ffmpeg_path: Option<&str>,
) -> DownloadSettings {
    let cache_dir = resolve_cache_dir(download_dir);
    let det = merge::detect_ffmpeg_with_custom(custom_ffmpeg_path);
    DownloadSettings {
        download_dir: download_dir.to_string_lossy().into_owned(),
        cache_dir: cache_dir.to_string_lossy().into_owned(),
        keep_episode_cache,
        ffmpeg_custom_path: custom_ffmpeg_path.unwrap_or("").to_string(),
        ffmpeg_available: det.is_some(),
        ffmpeg_resolved_path: det.as_ref().map(|d| d.path.to_string_lossy().into_owned()),
        ffmpeg_source: det.as_ref().map_or("none", |d| d.source).to_string(),
        reveal_supported: cfg!(all(desktop, not(target_env = "ohos"))),
    }
}

fn persist_settings_locked(st: &DownloadManagerState) {
    let Some(ref dir) = st.data_dir else {
        return;
    };
    let payload = PersistedSettings {
        download_dir: st.custom_download_dir.clone(),
        ffmpeg_custom_path: st.custom_ffmpeg_path.clone(),
        keep_episode_cache: Some(st.keep_episode_cache),
    };
    if let Ok(bytes) = serde_json::to_vec_pretty(&payload) {
        let _ = fs::write(dir.join(SETTINGS_FILE), bytes);
    }
}

fn persist_history_locked(st: &DownloadManagerState) {
    let Some(ref dir) = st.data_dir else {
        return;
    };
    let ordered: Vec<&DownloadTaskSnapshot> = st
        .order
        .iter()
        .filter_map(|id| st.tasks.get(id))
        .take(MAX_HISTORY_TASKS)
        .collect();
    if let Ok(bytes) = serde_json::to_vec_pretty(&ordered) {
        let _ = fs::write(dir.join(HISTORY_FILE), bytes);
    }
}

fn sanitize_filename_component(raw: &str, fallback: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(96));
    let mut last_space = false;
    for ch in raw.chars() {
        let replaced = match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => ' ',
            c if c.is_control() => ' ',
            c => c,
        };
        if replaced.is_whitespace() {
            if !last_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_space = true;
            }
        } else {
            cleaned.push(replaced);
            last_space = false;
        }
        if cleaned.chars().count() >= 80 {
            break;
        }
    }
    let trimmed = cleaned.trim().trim_end_matches('.').trim();
    let base = if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    };
    let upper = base.to_ascii_uppercase();
    let is_reserved_win = matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_reserved_win {
        format!("_{base}")
    } else {
        base
    }
}

fn unique_path_stem(dir: &Path, stem: &str, check_exts: &[&str]) -> String {
    let exists_any = |candidate: &str| {
        if dir.join(candidate).exists() {
            return true;
        }
        check_exts
            .iter()
            .any(|ext| dir.join(format!("{candidate}.{ext}")).exists())
    };
    if !exists_any(stem) {
        return stem.to_string();
    }
    for n in 2..=999 {
        let candidate = format!("{stem} ({n})");
        if !exists_any(&candidate) {
            return candidate;
        }
    }
    format!("{stem}-{}", now_ms())
}

fn emit_task_snapshot(app: &AppHandle, snap: &DownloadTaskSnapshot) {
    let _ = app.emit("hg:download-update", snap);
}

fn update_task_and_emit(
    app: &AppHandle,
    task_id: &str,
    persist: bool,
    f: impl FnOnce(&mut DownloadTaskSnapshot),
) {
    let snap = {
        let mut st = lock_state();
        let Some(task) = st.tasks.get_mut(task_id) else {
            return;
        };
        f(task);
        let copy = task.clone();
        if persist {
            persist_history_locked(&st);
        }
        copy
    };
    emit_task_snapshot(app, &snap);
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

fn quality_cache_tag(prefer_quality: Option<&str>) -> Option<String> {
    let q = prefer_quality.map(str::trim).filter(|s| !s.is_empty())?;
    let lower = q.to_ascii_lowercase();
    if matches!(lower.as_str(), "highest" | "auto" | "自动" | "自動") {
        return None;
    }
    let tag = sanitize_filename_component(&lower, "");
    (!tag.is_empty()).then_some(tag)
}

fn pick_url_from_play_info(info: &Value, prefer_hevc: bool, prefer_quality: Option<&str>) -> Option<String> {
    let non_empty = |v: &Value| {
        v.as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let raw_q = prefer_quality.map(str::trim).filter(|s| !s.is_empty());
    let norm_q = raw_q.filter(|s| !matches!(s.to_ascii_lowercase().as_str(), "auto" | "自动" | "自動"));

    let declared: Vec<&Value> = info
        .get("qualities")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|item| non_empty(&item["url"]).is_some())
                .collect()
        })
        .unwrap_or_default();
    let explicit_declared: Vec<&Value> = {
        let non_auto: Vec<&Value> = declared
            .iter()
            .copied()
            .filter(|item| !item["isAuto"].as_bool().unwrap_or(false))
            .collect();
        if !non_auto.is_empty() {
            non_auto
        } else {
            declared.clone()
        }
    };

    if let Some(q) = norm_q {
        let q_lower = q.to_ascii_lowercase();
        if q_lower == "hevc" {
            if let Some(u) = non_empty(&info["streams"]["hevc"])
                .or_else(|| non_empty(&info["video_url_hevc"]))
            {
                return Some(u);
            }
            if let Some(u) = explicit_declared
                .iter()
                .find(|item| {
                    item["id"].as_str().is_some_and(|s| s.to_ascii_lowercase().contains("hevc"))
                        || item["label"].as_str().is_some_and(|s| s.to_ascii_lowercase().contains("hevc"))
                })
                .and_then(|item| non_empty(&item["url"]))
            {
                return Some(u);
            }
        } else if q_lower == "main" {
            if let Some(u) = non_empty(&info["streams"]["main"])
                .or_else(|| non_empty(&info["video_url"]))
            {
                return Some(u);
            }
        } else if q_lower == "lowest" {
            if let Some(low) = explicit_declared
                .iter()
                .min_by_key(|item| {
                    let h = item["height"].as_u64().filter(|&v| v > 0).unwrap_or(u64::MAX);
                    let bw = item["bandwidth"].as_u64().filter(|&v| v > 0).unwrap_or(u64::MAX);
                    let w = item["width"].as_u64().filter(|&v| v > 0).unwrap_or(u64::MAX);
                    (h, bw, w)
                })
                .and_then(|item| non_empty(&item["url"]))
            {
                return Some(low);
            }
            return non_empty(&info["streams"]["main"])
                .or_else(|| non_empty(&info["video_url"]))
                .or_else(|| non_empty(&info["streams"]["hevc"]))
                .or_else(|| non_empty(&info["video_url_hevc"]));
        } else if q_lower != "highest" {
            if let Some(exact) = explicit_declared
                .iter()
                .find(|item| {
                    item["id"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(q))
                        || item["label"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(q))
                })
                .and_then(|item| non_empty(&item["url"]))
            {
                return Some(exact);
            }
            if let Some(target_h) = parse_target_height(q) {
                if let Some(closest) = explicit_declared
                    .iter()
                    .filter(|item| item["height"].as_u64().is_some_and(|h| h > 0))
                    .min_by_key(|item| {
                        let h = item["height"].as_u64().unwrap_or(0) as i64;
                        let diff = (h - target_h as i64).abs();
                        let bw_inv = u64::MAX.saturating_sub(item["bandwidth"].as_u64().unwrap_or(0));
                        (diff, bw_inv)
                    })
                    .and_then(|item| non_empty(&item["url"]))
                {
                    return Some(closest);
                }
            }
        }
    }

    // Unified "highest" (and deterministic fallback): prefer highest declared stream when present,
    // otherwise pick HEVC (if enabled) or main stream consistently across every episode.
    if let Some(best) = explicit_declared
        .iter()
        .max_by_key(|item| {
            (
                item["height"].as_u64().unwrap_or(0),
                item["bandwidth"].as_u64().unwrap_or(0),
                item["width"].as_u64().unwrap_or(0),
            )
        })
        .and_then(|item| non_empty(&item["url"]))
    {
        return Some(best);
    }

    if prefer_hevc {
        if let Some(u) = non_empty(&info["streams"]["hevc"]).or_else(|| non_empty(&info["video_url_hevc"])) {
            return Some(u);
        }
    }

    non_empty(&info["streams"]["main"])
        .or_else(|| non_empty(&info["video_url"]))
        .or_else(|| non_empty(&info["streams"]["hevc"]))
        .or_else(|| non_empty(&info["video_url_hevc"]))
}

fn url_looks_hls_by_syntax(url: &str) -> Option<bool> {
    if is_inline_playlist_url(url) {
        return Some(true);
    }
    let clean = url.split('#').next().unwrap_or(url);
    let path_part = clean.split('?').next().unwrap_or(clean).to_ascii_lowercase();
    if path_part.ends_with(".m3u8") || path_part.ends_with(".m3u") {
        return Some(true);
    }
    if path_part.ends_with(".mp4")
        || path_part.ends_with(".m4v")
        || path_part.ends_with(".mov")
        || path_part.ends_with(".webm")
        || path_part.ends_with(".mkv")
        || path_part.ends_with(".avi")
        || path_part.ends_with(".flv")
        || path_part.ends_with(".ts")
    {
        return Some(false);
    }
    None
}

async fn resolve_is_hls(url: &str, cancel: &AtomicBool) -> Result<bool, String> {
    if let Some(known) = url_looks_hls_by_syntax(url) {
        return Ok(known);
    }
    let (_final, ctype, head) = stream::fetch_small_bytes(
        url,
        Some("bytes=0-4095"),
        Some("application/vnd.apple.mpegurl, application/x-mpegurl, */*"),
        64 * 1024,
        20,
        cancel,
    )
    .await?;
    if let Some(ref ct) = ctype {
        if ct.contains("mpegurl") {
            return Ok(true);
        }
        if ct.starts_with("video/") && !ct.contains("mp2t") {
            return Ok(false);
        }
    }
    Ok(String::from_utf8_lossy(&head).contains("#EXTM3U"))
}

fn format_episode_file_stem(ep_idx: usize, ep: u32, ep_title: Option<&str>, _total_eps: usize) -> String {
    let ep_num = ep.max((ep_idx + 1) as u32).max(1);
    let num_part = format!("E{ep_num:02}");
    let clean_title = ep_title
        .map(|s| sanitize_filename_component(s, ""))
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(&num_part));
    match clean_title {
        Some(t) => format!("{num_part} - {t}"),
        None => num_part,
    }
}

fn is_valid_cached_episode_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() < 1024 {
        return false;
    }
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "mp4" | "m4v" | "mov" | "ts" => merge::sniff_container(path) != merge::ContainerKind::Unknown,
        "mkv" | "webm" => true,
        _ => false,
    }
}

fn find_cached_episode_file(work_dir: &Path, ep_num: u32, safe_ep_stem: &str) -> Option<PathBuf> {
    const VIDEO_EXTS: &[&str] = &["mp4", "ts", "mkv", "webm", "mov", "m4v"];
    for ext in VIDEO_EXTS {
        let exact = work_dir.join(format!("{safe_ep_stem}.{ext}"));
        if is_valid_cached_episode_file(&exact) {
            return Some(exact);
        }
    }
    let prefix = format!("e{ep_num:02}");
    let prefix_dash = format!("{prefix} - ");
    let Ok(entries) = fs::read_dir(work_dir) else {
        return None;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_ascii_lowercase) else {
            continue;
        };
        if name.ends_with(".part")
            || name.ends_with(".tmp-merge.ts")
            || name.ends_with(".audio.m4a")
            || name.ends_with(".muxed.mp4")
            || name.starts_with(".hgdl-")
        {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()).map(str::to_ascii_lowercase) else {
            continue;
        };
        if (stem == prefix || stem.starts_with(&prefix_dash)) && is_valid_cached_episode_file(&path) {
            return Some(path);
        }
    }
    None
}

fn format_ascii_episode_range(episodes: &[DownloadEpisodeInput]) -> Option<String> {
    let mut nums: Vec<u32> = episodes
        .iter()
        .filter_map(|e| (e.ep > 0).then_some(e.ep))
        .collect();
    nums.sort_unstable();
    nums.dedup();
    if nums.len() <= 1 {
        return None;
    }
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for n in &nums {
        if let Some(last) = runs.last_mut() {
            if *n == last.1.saturating_add(1) {
                last.1 = *n;
                continue;
            }
        }
        runs.push((*n, *n));
    }
    if runs.len() == 1 {
        let (a, b) = runs[0];
        return Some(format!("E{a:02}-E{b:02}"));
    }
    if runs.len() <= 3 {
        let joined = runs
            .iter()
            .map(|(a, b)| {
                if a == b {
                    format!("E{a:02}")
                } else {
                    format!("E{a:02}-E{b:02}")
                }
            })
            .collect::<Vec<_>>()
            .join(",");
        return Some(joined);
    }
    Some(format!(
        "E{:02}-E{:02}({})",
        nums[0],
        nums[nums.len() - 1],
        nums.len()
    ))
}

fn resolve_episode_range_label(
    episodes: &[DownloadEpisodeInput],
    requested: Option<&str>,
) -> Option<String> {
    if let Some(raw) = requested {
        let clean = sanitize_filename_component(raw.trim(), "");
        if !clean.is_empty() {
            return Some(clean);
        }
    }
    format_ascii_episode_range(episodes)
}

fn pick_direct_ext(url: &str, ctype: Option<&str>) -> &'static str {
    if let Some(ct) = ctype {
        if ct.contains("mp4") {
            return "mp4";
        }
        if ct.contains("webm") {
            return "webm";
        }
        if ct.contains("matroska") || ct.contains("mkv") {
            return "mkv";
        }
        if ct.contains("mp2t") {
            return "ts";
        }
    }
    let clean = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if clean.ends_with(".webm") {
        "webm"
    } else if clean.ends_with(".mkv") {
        "mkv"
    } else if clean.ends_with(".mov") {
        "mov"
    } else if clean.ends_with(".ts") {
        "ts"
    } else {
        "mp4"
    }
}

async fn resolve_episode_play_url(
    video_id: i64,
    ep: u32,
    hint_url: Option<&str>,
    token: Option<String>,
    prefer_hevc: bool,
    prefer_quality: Option<&str>,
    force_refresh: bool,
) -> Result<String, String> {
    if !force_refresh {
        if let Some(u) = hint_url.map(str::trim).filter(|s| {
            !s.is_empty()
                && (s.starts_with("http://")
                    || s.starts_with("https://")
                    || is_inline_playlist_url(s))
        }) {
            return Ok(u.to_string());
        }
    }
    if video_id <= 0 {
        return Err(i18n_err::key("error.extDownloadResolveUrlFailed"));
    }
    let mut info = crate::source::commands::invoke_active_with_interaction(
        "playback",
        json!({ "id": video_id, "ep": ep }),
        token,
        None,
        false,
    )
    .await
    .map_err(|e| i18n_err::fmt1("error.extDownloadResolveUrlDetail", redact_error_proxy_auth(&e)))?;
    crate::source::commands::normalize_play_info(&mut info);
    register_play_info_media(&mut info);
    pick_url_from_play_info(&info, prefer_hevc, prefer_quality)
        .ok_or_else(|| i18n_err::key("error.extDownloadResolveUrlFailed"))
}

fn replace_temp_file(src: &Path, dst: &Path) -> Result<(), String> {
    if dst.exists() {
        let _ = fs::remove_file(dst);
    }
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    fs::copy(src, dst)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    let _ = fs::remove_file(src);
    Ok(())
}

fn cleanup_partial_work_files(work_dir: &Path) {
    let Ok(entries) = fs::read_dir(work_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            if let Some(name) = entry.file_name().to_str() {
                if name.ends_with(".part")
                    || name.starts_with(".hgdl-concat-")
                    || name.starts_with(".hgdl-norm-")
                    || name.starts_with(".hgdl-xc-")
                    || name.ends_with(".tmp-merge.ts")
                {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
}

fn dir_is_empty(dir: &Path) -> bool {
    fs::read_dir(dir)
        .map(|mut it| it.next().is_none())
        .unwrap_or(true)
}

fn measure_output_bytes(path: &Path, is_dir: bool) -> u64 {
    if !is_dir {
        return fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    }
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .sum()
}

async fn execute_download_job(app: &AppHandle, task_id: &str, job: ActiveJob) {
    let cancel = Arc::clone(&job.cancel);
    let download_dir = {
        let st = lock_state();
        resolve_download_dir_locked(&st)
    };

    if let Err(e) = fs::create_dir_all(&download_dir) {
        update_task_and_emit(app, task_id, true, |t| {
            t.status = DownloadTaskStatus::Failed;
            t.error = Some(i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()));
            t.finished_at_ms = Some(now_ms());
        });
        return;
    }

    let safe_title = sanitize_filename_component(&job.request.title, "video");
    let range_suffix = resolve_episode_range_label(
        &job.request.episodes,
        job.request.episode_range_label.as_deref(),
    );
    let base_stem = match range_suffix {
        Some(ref suffix) => format!("{safe_title} {suffix}"),
        None => safe_title.clone(),
    };
    let unique_stem = unique_path_stem(&download_dir, &base_stem, &["mp4", "ts", "mkv", "webm"]);
    let cache_root = resolve_cache_dir(&download_dir);
    if let Err(e) = fs::create_dir_all(&cache_root) {
        update_task_and_emit(app, task_id, true, |t| {
            t.status = DownloadTaskStatus::Failed;
            t.error = Some(i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()));
            t.finished_at_ms = Some(now_ms());
        });
        return;
    }
    // Stable per-video cache folder (scoped by explicit non-default quality tier) so repeated episode
    // selections reuse matching cached files without mixing different quality tiers during merge.
    let cache_folder_name = match quality_cache_tag(job.request.prefer_quality.as_deref()) {
        Some(tag) => format!("{safe_title} [{tag}]"),
        None => safe_title.clone(),
    };
    let work_dir = cache_root.join(&cache_folder_name);
    if let Err(e) = fs::create_dir_all(&work_dir) {
        update_task_and_emit(app, task_id, true, |t| {
            t.status = DownloadTaskStatus::Failed;
            t.error = Some(i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()));
            t.finished_at_ms = Some(now_ms());
        });
        return;
    }

    let hls_unwrap = crate::source::active_hls_unwrap();
    let total_eps = job.request.episodes.len().max(1);
    let mut downloaded_files: Vec<PathBuf> = Vec::with_capacity(total_eps);
    let mut task_episode_files: Vec<PathBuf> = Vec::with_capacity(total_eps);
    let mut used_ep_stems: HashSet<String> = HashSet::with_capacity(total_eps);
    let mut total_downloaded_bytes: u64 = 0;

    let result: Result<(PathBuf, bool, Option<String>, bool), String> = async {
        let mut last_emit_time = std::time::Instant::now();

        for (ep_idx, ep_spec) in job.request.episodes.iter().enumerate() {
            if cancel.load(Ordering::Acquire) {
                return Err(i18n_err::key("error.extDownloadCancelled"));
            }

            update_task_and_emit(app, task_id, false, |t| {
                t.status = DownloadTaskStatus::Downloading;
                t.completed_episodes = ep_idx;
                t.current_episode_ep = Some(ep_spec.ep);
                t.current_episode_title = ep_spec.title.clone();
                t.segment_done = 0;
                t.segment_total = 0;
                t.total_bytes = None;
                t.progress = (ep_idx as f64) / (total_eps as f64);
            });

            let ep_num = ep_spec.ep.max((ep_idx + 1) as u32).max(1);
            let ep_stem = format_episode_file_stem(
                ep_idx,
                ep_spec.ep,
                ep_spec.title.as_deref(),
                total_eps,
            );
            let mut safe_ep_stem = sanitize_filename_component(&ep_stem, &format!("E{ep_num:02}"));
            if !used_ep_stems.insert(safe_ep_stem.to_ascii_lowercase()) {
                safe_ep_stem = format!("{safe_ep_stem} ({})", ep_idx + 1);
                used_ep_stems.insert(safe_ep_stem.to_ascii_lowercase());
            }

            if let Some(cached_path) = find_cached_episode_file(&work_dir, ep_num, &safe_ep_stem) {
                let cached_bytes = fs::metadata(&cached_path).map(|m| m.len()).unwrap_or(0);
                total_downloaded_bytes = total_downloaded_bytes.saturating_add(cached_bytes);
                task_episode_files.push(cached_path.clone());
                downloaded_files.push(cached_path);
                let next_progress = (((ep_idx + 1) as f64) * 0.92 / (total_eps as f64)).min(0.95);
                update_task_and_emit(app, task_id, false, |t| {
                    t.completed_episodes = ep_idx + 1;
                    t.downloaded_bytes = total_downloaded_bytes;
                    t.progress = next_progress;
                });
                continue;
            }

            let mut play_url = resolve_episode_play_url(
                job.request.video_id,
                ep_spec.ep,
                ep_spec.stream_url.as_deref(),
                job.token.clone(),
                job.request.prefer_hevc,
                job.request.prefer_quality.as_deref(),
                false,
            )
            .await?;

            // If a provided stream_url fails due to expiration, refresh via playback once when possible.
            let is_hls = match resolve_is_hls(&play_url, &cancel).await {
                Ok(v) => v,
                Err(first_err) if ep_spec.stream_url.is_some() && job.request.video_id > 0 => {
                    play_url = resolve_episode_play_url(
                        job.request.video_id,
                        ep_spec.ep,
                        None,
                        job.token.clone(),
                        job.request.prefer_hevc,
                        job.request.prefer_quality.as_deref(),
                        true,
                    )
                    .await?;
                    resolve_is_hls(&play_url, &cancel).await.map_err(|_| first_err)?
                }
                Err(e) => return Err(e),
            };

            let final_ep_path = if is_hls {
                let plan = hls::resolve_hls_playlist(
                    &play_url,
                    hls_unwrap,
                    job.request.prefer_quality.as_deref(),
                    &cancel,
                )
                .await?;
                let seg_total = plan.video.segments_count
                    + plan.audio.as_ref().map_or(0, |a| a.segments_count);
                update_task_and_emit(app, task_id, false, |t| {
                    t.segment_total = seg_total;
                    t.segment_done = 0;
                });

                let v_tmp = work_dir.join(format!("{safe_ep_stem}.vid.part"));
                let v_track = hls::download_hls_track_to_file(
                    &plan.video,
                    &v_tmp,
                    hls_unwrap,
                    Arc::clone(&cancel),
                    |done, _total, ep_bytes| {
                        let frac = if seg_total > 0 {
                            (done as f64 / seg_total as f64).min(1.0)
                        } else {
                            0.0
                        };
                        let overall = ((ep_idx as f64) + frac * 0.92) / (total_eps as f64);
                        if last_emit_time.elapsed().as_millis() >= PROGRESS_EMIT_MIN_MS
                            || done == plan.video.segments_count
                        {
                            last_emit_time = std::time::Instant::now();
                            update_task_and_emit(app, task_id, false, |t| {
                                t.segment_done = done;
                                t.downloaded_bytes = total_downloaded_bytes.saturating_add(ep_bytes);
                                t.progress = overall.min(0.99);
                            });
                        }
                    },
                )
                .await?;

                let v_ext = match v_track.container {
                    hls::HlsContainer::Fmp4 => "mp4",
                    _ => "ts",
                };
                let v_named = work_dir.join(format!("{safe_ep_stem}.{v_ext}"));
                replace_temp_file(&v_tmp, &v_named)?;
                total_downloaded_bytes = total_downloaded_bytes.saturating_add(v_track.bytes_written);

                if let Some(ref audio_plan) = plan.audio {
                    let a_tmp = work_dir.join(format!("{safe_ep_stem}.aud.part"));
                    let v_done = plan.video.segments_count;
                    let a_track = hls::download_hls_track_to_file(
                        audio_plan,
                        &a_tmp,
                        hls_unwrap,
                        Arc::clone(&cancel),
                        |done, _total, ep_bytes| {
                            let combined_done = v_done + done;
                            let frac = if seg_total > 0 {
                                (combined_done as f64 / seg_total as f64).min(1.0)
                            } else {
                                0.0
                            };
                            let overall = ((ep_idx as f64) + frac * 0.92) / (total_eps as f64);
                            if last_emit_time.elapsed().as_millis() >= PROGRESS_EMIT_MIN_MS
                                || done == audio_plan.segments_count
                            {
                                last_emit_time = std::time::Instant::now();
                                update_task_and_emit(app, task_id, false, |t| {
                                    t.segment_done = combined_done;
                                    t.downloaded_bytes =
                                        total_downloaded_bytes.saturating_add(ep_bytes);
                                    t.progress = overall.min(0.99);
                                });
                            }
                        },
                    )
                    .await?;
                    total_downloaded_bytes =
                        total_downloaded_bytes.saturating_add(a_track.bytes_written);

                    let a_named = work_dir.join(format!("{safe_ep_stem}.audio.m4a"));
                    replace_temp_file(&a_tmp, &a_named)?;
                    let custom_ffmpeg = {
                        let st = lock_state();
                        st.custom_ffmpeg_path.clone()
                    };
                    if let Some(det) = merge::detect_ffmpeg_with_custom(custom_ffmpeg.as_deref()) {
                        let muxed = work_dir.join(format!("{safe_ep_stem}.muxed.mp4"));
                        let final_muxed = work_dir.join(format!("{safe_ep_stem}.mp4"));
                        if merge::remux_single_with_ffmpeg_if_possible(
                            &det.path,
                            &v_named,
                            Some(&a_named),
                            &muxed,
                            Some(&cancel),
                        )
                        .is_ok()
                        {
                            let _ = fs::remove_file(&v_named);
                            let _ = fs::remove_file(&a_named);
                            replace_temp_file(&muxed, &final_muxed)?;
                            final_muxed
                        } else {
                            let _ = fs::remove_file(&muxed);
                            let _ = fs::remove_file(&a_named);
                            if cancel.load(Ordering::Acquire) {
                                return Err(i18n_err::key("error.extDownloadCancelled"));
                            }
                            v_named
                        }
                    } else {
                        let _ = fs::remove_file(&a_named);
                        v_named
                    }
                } else {
                    v_named
                }
            } else {
                let raw_tmp = work_dir.join(format!("{safe_ep_stem}.direct.part"));
                let decrypt = lookup_stream_decrypt_with_role(&play_url);
                let (ep_bytes, ctype) = stream::download_direct_to_file(
                    &play_url,
                    &raw_tmp,
                    &cancel,
                    hls_unwrap,
                    decrypt,
                    |done_bytes, total_ep_bytes| {
                        let frac = match total_ep_bytes {
                            Some(tot) if tot > 0 => (done_bytes as f64 / tot as f64).min(1.0),
                            _ => 0.0,
                        };
                        let overall = ((ep_idx as f64) + frac * 0.92) / (total_eps as f64);
                        if last_emit_time.elapsed().as_millis() >= PROGRESS_EMIT_MIN_MS {
                            last_emit_time = std::time::Instant::now();
                            update_task_and_emit(app, task_id, false, |t| {
                                t.downloaded_bytes =
                                    total_downloaded_bytes.saturating_add(done_bytes);
                                t.total_bytes = total_ep_bytes;
                                t.progress = overall.min(0.99);
                            });
                        }
                    },
                )
                .await?;
                total_downloaded_bytes = total_downloaded_bytes.saturating_add(ep_bytes);
                let ext = pick_direct_ext(&play_url, ctype.as_deref());
                let named = work_dir.join(format!("{safe_ep_stem}.{ext}"));
                replace_temp_file(&raw_tmp, &named)?;
                named
            };

            task_episode_files.push(final_ep_path.clone());
            downloaded_files.push(final_ep_path);
            update_task_and_emit(app, task_id, false, |t| {
                t.completed_episodes = ep_idx + 1;
                t.downloaded_bytes = total_downloaded_bytes;
            });
        }

        if cancel.load(Ordering::Acquire) {
            return Err(i18n_err::key("error.extDownloadCancelled"));
        }

        let (custom_ffmpeg, keep_cache) = {
            let st = lock_state();
            (st.custom_ffmpeg_path.clone(), st.keep_episode_cache)
        };

        if total_eps == 1 {
            let src = downloaded_files.remove(0);
            let single_stem = download_dir.join(&unique_stem);
            if merge::sniff_container(&src) == merge::ContainerKind::MpegTs {
                if let Some(det) = merge::detect_ffmpeg_with_custom(custom_ffmpeg.as_deref()) {
                    let mp4_out = single_stem.with_extension("mp4");
                    if merge::remux_single_with_ffmpeg_if_possible(
                        &det.path,
                        &src,
                        None,
                        &mp4_out,
                        Some(&cancel),
                    )
                    .is_ok()
                    {
                        if !keep_cache {
                            let _ = fs::remove_file(&src);
                        }
                        return Ok((mp4_out, false, None, true));
                    }
                    if cancel.load(Ordering::Acquire) {
                        let _ = fs::remove_file(&mp4_out);
                        return Err(i18n_err::key("error.extDownloadCancelled"));
                    }
                }
            }
            let ext = src.extension().and_then(|s| s.to_str()).unwrap_or("mp4");
            let dst = single_stem.with_extension(ext);
            merge::export_file(&src, &dst, keep_cache)?;
            return Ok((dst, false, None, false));
        }

        if !job.request.merge_episodes {
            let out_dir = download_dir.join(&unique_stem);
            fs::create_dir_all(&out_dir)
                .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
            for src in downloaded_files {
                if let Some(name) = src.file_name() {
                    let dst = out_dir.join(name);
                    merge::export_file(&src, &dst, keep_cache)?;
                }
            }
            return Ok((out_dir, true, None, false));
        }

        update_task_and_emit(app, task_id, false, |t| {
            t.status = DownloadTaskStatus::Merging;
            t.progress = 0.95;
        });

        let out_stem = download_dir.join(&unique_stem);
        let fallback_dir = download_dir.join(&unique_stem);
        let files_for_merge = std::mem::take(&mut downloaded_files);
        let files_for_pending = files_for_merge.clone();
        let out_stem_for_pending = out_stem.clone();
        let fallback_for_pending = fallback_dir.clone();
        let work_dir_for_merge = work_dir.clone();
        let cancel_for_merge = Arc::clone(&cancel);
        let outcome = tokio::task::spawn_blocking(move || {
            merge::merge_episode_files(
                &files_for_merge,
                &out_stem,
                &work_dir_for_merge,
                &fallback_dir,
                custom_ffmpeg.as_deref(),
                keep_cache,
                Some(&cancel_for_merge),
            )
        })
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadMergeFailed", e.to_string()))??;

        match outcome {
            merge::MergeOutcome::SingleFile { path, used_ffmpeg } => {
                Ok((path, false, None, used_ffmpeg))
            }
            merge::MergeOutcome::FallbackDirectory { dir, reason } => {
                Ok((dir, true, Some(reason), false))
            }
            merge::MergeOutcome::NeedsTranscode { plan, ffmpeg_path } => {
                let pending = PendingTranscodeJob {
                    episode_files: files_for_pending,
                    work_dir: work_dir.clone(),
                    out_stem: out_stem_for_pending,
                    fallback_dir: fallback_for_pending,
                    ffmpeg_path,
                    plan: plan.clone(),
                    total_eps,
                    cancel: Arc::clone(&cancel),
                };
                {
                    let mut st = lock_state();
                    st.pending_transcodes.insert(task_id.to_string(), pending);
                }
                update_task_and_emit(app, task_id, true, |t| {
                    t.status = DownloadTaskStatus::AwaitingTranscode;
                    t.completed_episodes = total_eps;
                    t.progress = 0.94;
                    t.transcode_prompt = Some(plan);
                    t.error = None;
                });
                return Err(String::from("__AWAITING_TRANSCODE__"));
            }
        }
    }
    .await;

    if matches!(&result, Err(marker) if marker == "__AWAITING_TRANSCODE__") {
        cleanup_partial_work_files(&work_dir);
        return;
    }

    let keep_cache_now = {
        let st = lock_state();
        st.keep_episode_cache
    };
    cleanup_partial_work_files(&work_dir);
    if !keep_cache_now {
        for f in &task_episode_files {
            if f.starts_with(&work_dir) && f.is_file() {
                let _ = fs::remove_file(f);
            }
        }
    }
    if dir_is_empty(&work_dir) {
        let _ = fs::remove_dir(&work_dir);
    }

    match result {
        Ok((output_path, output_is_dir, fallback_reason, used_ffmpeg)) => {
            let actual_bytes = measure_output_bytes(&output_path, output_is_dir);
            update_task_and_emit(app, task_id, true, |t| {
                t.status = DownloadTaskStatus::Completed;
                t.completed_episodes = total_eps;
                t.progress = 1.0;
                if actual_bytes > 0 {
                    t.downloaded_bytes = actual_bytes;
                }
                t.total_bytes = None;
                t.output_path = Some(output_path.to_string_lossy().into_owned());
                t.output_is_dir = output_is_dir;
                t.merge_fallback_reason = fallback_reason;
                t.transcode_prompt = None;
                t.used_ffmpeg = used_ffmpeg;
                t.error = None;
                t.finished_at_ms = Some(now_ms());
            });
        }
        Err(err_msg) => {
            let is_cancelled = cancel.load(Ordering::Acquire);
            update_task_and_emit(app, task_id, true, |t| {
                t.status = if is_cancelled {
                    DownloadTaskStatus::Cancelled
                } else {
                    DownloadTaskStatus::Failed
                };
                t.transcode_prompt = None;
                t.error = Some(if is_cancelled {
                    i18n_err::key("error.extDownloadCancelled")
                } else {
                    err_msg
                });
                t.finished_at_ms = Some(now_ms());
            });
        }
    }
}

fn ensure_worker_started(app: &AppHandle) {
    let should_spawn = {
        let mut st = lock_state();
        if st.worker_started || st.shutting_down {
            false
        } else {
            st.worker_started = true;
            true
        }
    };
    if !should_spawn {
        return;
    }

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let next_job: Option<(String, ActiveJob)> = {
                let mut st = lock_state();
                if st.shutting_down {
                    st.worker_started = false;
                    return;
                }
                let mut picked = None;
                while let Some(id) = st.queue.pop_front() {
                    if let Some(job) = st.jobs.remove(&id) {
                        if job.cancel.load(Ordering::Acquire) {
                            continue;
                        }
                        picked = Some((id, job));
                        break;
                    }
                }
                picked
            };

            if let Some((task_id, job)) = next_job {
                let running_cancel = Arc::clone(&job.cancel);
                {
                    let mut st = lock_state();
                    st.jobs.insert(
                        task_id.clone(),
                        ActiveJob {
                            request: job.request.clone(),
                            token: job.token.clone(),
                            cancel: running_cancel,
                        },
                    );
                }
                execute_download_job(&app_handle, &task_id, job).await;
                let mut st = lock_state();
                st.jobs.remove(&task_id);
                continue;
            }

            WORKER_NOTIFY.notified().await;
        }
    });
}

#[tauri::command]
pub async fn download_start(
    app: AppHandle,
    api: State<'_, Api>,
    mut request: DownloadStartRequest,
) -> Result<String, String> {
    if request.episodes.is_empty() {
        return Err(i18n_err::key("error.extDownloadNoEpisodes"));
    }

    let episode_range_label =
        resolve_episode_range_label(&request.episodes, request.episode_range_label.as_deref());
    request.episode_range_label = episode_range_label.clone();

    refresh_default_download_dir(&app);
    ensure_worker_started(&app);

    let (task_id, snapshot) = {
        let mut st = lock_state();
        if st.shutting_down {
            return Err(i18n_err::key("error.extDownloadCancelled"));
        }
        st.seq = st.seq.wrapping_add(1);
        let id = format!("dl-{}-{}", now_ms(), st.seq);
        let snap = DownloadTaskSnapshot {
            id: id.clone(),
            title: request.title.clone(),
            video_id: request.video_id,
            status: DownloadTaskStatus::Queued,
            merge_episodes: request.merge_episodes,
            total_episodes: request.episodes.len(),
            completed_episodes: 0,
            episode_range_label,
            current_episode_ep: request.episodes.first().map(|e| e.ep),
            current_episode_title: request.episodes.first().and_then(|e| e.title.clone()),
            downloaded_bytes: 0,
            total_bytes: None,
            segment_done: 0,
            segment_total: 0,
            progress: 0.0,
            output_path: None,
            output_is_dir: false,
            merge_fallback_reason: None,
            transcode_prompt: None,
            used_ffmpeg: false,
            error: None,
            created_at_ms: now_ms(),
            finished_at_ms: None,
        };
        st.order.insert(0, id.clone());
        while st.order.len() > MAX_HISTORY_TASKS {
            if let Some(old_id) = st.order.pop() {
                st.tasks.remove(&old_id);
            }
        }
        st.tasks.insert(id.clone(), snap.clone());
        st.queue.push_back(id.clone());
        st.jobs.insert(
            id.clone(),
            ActiveJob {
                request,
                token: api.optional_token(),
                cancel: Arc::new(AtomicBool::new(false)),
            },
        );
        persist_history_locked(&st);
        (id, snap)
    };

    emit_task_snapshot(&app, &snapshot);
    WORKER_NOTIFY.notify_one();
    Ok(task_id)
}

#[tauri::command]
pub fn download_cancel(app: AppHandle, id: String) -> Result<(), String> {
    let emitted = {
        let mut st = lock_state();
        if let Some(job) = st.jobs.get(&id) {
            job.cancel.store(true, Ordering::Release);
        }
        if let Some(pending) = st.pending_transcodes.remove(&id) {
            pending.cancel.store(true, Ordering::Release);
        }
        if let Some(flag) = st.transcode_cancels.get(&id) {
            flag.store(true, Ordering::Release);
        }
        if let Some(task) = st.tasks.get_mut(&id) {
            if matches!(
                task.status,
                DownloadTaskStatus::Queued
                    | DownloadTaskStatus::Downloading
                    | DownloadTaskStatus::Merging
                    | DownloadTaskStatus::AwaitingTranscode
                    | DownloadTaskStatus::Transcoding
            ) {
                task.status = DownloadTaskStatus::Cancelled;
                task.transcode_prompt = None;
                task.error = Some(i18n_err::key("error.extDownloadCancelled"));
                task.finished_at_ms = Some(now_ms());
                let copy = task.clone();
                persist_history_locked(&st);
                Some(copy)
            } else {
                None
            }
        } else {
            None
        }
    };
    if let Some(snap) = emitted {
        emit_task_snapshot(&app, &snap);
    }
    Ok(())
}

#[tauri::command]
pub async fn download_confirm_transcode(
    app: AppHandle,
    id: String,
    accept: bool,
) -> Result<(), String> {
    let (pending, keep_cache) = {
        let mut st = lock_state();
        let pending = st
            .pending_transcodes
            .remove(&id)
            .ok_or_else(|| i18n_err::key("error.extDownloadTranscodeExpired"))?;
        (pending, st.keep_episode_cache)
    };

    let PendingTranscodeJob {
        episode_files,
        work_dir,
        out_stem,
        fallback_dir,
        ffmpeg_path,
        plan,
        total_eps,
        cancel,
    } = pending;

    if !accept {
        let fallback_dir_io = fallback_dir.clone();
        let files_io = episode_files.clone();
        let work_dir_io = work_dir.clone();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            fs::create_dir_all(&fallback_dir_io)
                .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
            for src in &files_io {
                if let Some(name) = src.file_name() {
                    let dst = fallback_dir_io.join(name);
                    if dst != *src {
                        merge::export_file(src, &dst, keep_cache)?;
                    }
                }
            }
            cleanup_partial_work_files(&work_dir_io);
            if !keep_cache {
                for f in &files_io {
                    if f.starts_with(&work_dir_io) && f.is_file() {
                        let _ = fs::remove_file(f);
                    }
                }
            }
            if dir_is_empty(&work_dir_io) {
                let _ = fs::remove_dir(&work_dir_io);
            }
            Ok(())
        })
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))??;

        let actual_bytes = measure_output_bytes(&fallback_dir, true);
        update_task_and_emit(&app, &id, true, |t| {
            t.status = DownloadTaskStatus::Completed;
            t.completed_episodes = total_eps;
            t.progress = 1.0;
            if actual_bytes > 0 {
                t.downloaded_bytes = actual_bytes;
            }
            t.output_path = Some(fallback_dir.to_string_lossy().into_owned());
            t.output_is_dir = true;
            t.merge_fallback_reason = Some(plan.reason_detail.clone());
            t.transcode_prompt = None;
            t.used_ffmpeg = false;
            t.error = None;
            t.finished_at_ms = Some(now_ms());
        });
        return Ok(());
    }

    let transcode_cancel = Arc::new(AtomicBool::new(cancel.load(Ordering::Acquire)));
    {
        let mut st = lock_state();
        st.transcode_cancels
            .insert(id.clone(), Arc::clone(&transcode_cancel));
    }
    update_task_and_emit(&app, &id, false, |t| {
        t.status = DownloadTaskStatus::Transcoding;
        t.transcode_prompt = None;
        t.completed_episodes = 0;
        t.progress = 0.05;
        t.error = None;
    });

    let app_handle = app.clone();
    let task_id = id.clone();
    tauri::async_runtime::spawn(async move {
        let target_mp4 = out_stem.with_extension("mp4");
        let target_mp4_run = target_mp4.clone();
        let files_run = episode_files.clone();
        let work_dir_run = work_dir.clone();
        let plan_run = plan.clone();
        let cancel_run = Arc::clone(&transcode_cancel);
        let app_progress = app_handle.clone();
        let id_progress = task_id.clone();

        let res = tokio::task::spawn_blocking(move || {
            merge::transcode_and_merge_to_highest(
                &ffmpeg_path,
                &files_run,
                &target_mp4_run,
                &work_dir_run,
                &plan_run,
                &cancel_run,
                |done_idx, total| {
                    if cancel_run.load(Ordering::Acquire) {
                        return;
                    }
                    let frac = if total > 0 {
                        0.05 + (done_idx as f64 / total as f64) * 0.88
                    } else {
                        0.5
                    };
                    update_task_and_emit(&app_progress, &id_progress, false, |t| {
                        t.status = DownloadTaskStatus::Transcoding;
                        t.completed_episodes = done_idx;
                        t.progress = frac.min(0.96);
                    });
                },
            )
        })
        .await
        .map_err(|e| i18n_err::fmt1("error.extDownloadMergeFailed", e.to_string()))
        .and_then(|inner| inner);

        let keep_cache_now = {
            let mut st = lock_state();
            st.transcode_cancels.remove(&task_id);
            st.keep_episode_cache
        };
        if res.is_err() {
            let _ = fs::remove_file(&target_mp4);
        }
        cleanup_partial_work_files(&work_dir);
        if res.is_ok() && !keep_cache_now {
            for f in &episode_files {
                if f.starts_with(&work_dir) && f.is_file() {
                    let _ = fs::remove_file(f);
                }
            }
        }
        if dir_is_empty(&work_dir) {
            let _ = fs::remove_dir(&work_dir);
        }

        match res {
            Ok(()) => {
                let actual_bytes = measure_output_bytes(&target_mp4, false);
                update_task_and_emit(&app_handle, &task_id, true, |t| {
                    t.status = DownloadTaskStatus::Completed;
                    t.completed_episodes = total_eps;
                    t.progress = 1.0;
                    if actual_bytes > 0 {
                        t.downloaded_bytes = actual_bytes;
                    }
                    t.output_path = Some(target_mp4.to_string_lossy().into_owned());
                    t.output_is_dir = false;
                    t.merge_fallback_reason = None;
                    t.transcode_prompt = None;
                    t.used_ffmpeg = true;
                    t.error = None;
                    t.finished_at_ms = Some(now_ms());
                });
            }
            Err(err_msg) => {
                let is_cancelled = transcode_cancel.load(Ordering::Acquire);
                update_task_and_emit(&app_handle, &task_id, true, |t| {
                    t.status = if is_cancelled {
                        DownloadTaskStatus::Cancelled
                    } else {
                        DownloadTaskStatus::Failed
                    };
                    t.transcode_prompt = None;
                    t.error = Some(if is_cancelled {
                        i18n_err::key("error.extDownloadCancelled")
                    } else {
                        i18n_err::fmt1("error.extDownloadTranscodeFailed", err_msg)
                    });
                    t.finished_at_ms = Some(now_ms());
                });
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub fn download_list() -> Result<Vec<DownloadTaskSnapshot>, String> {
    let st = lock_state();
    Ok(st
        .order
        .iter()
        .filter_map(|id| st.tasks.get(id).cloned())
        .collect())
}

fn move_path_to_trash(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::UI::Shell::{
            SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
            FO_DELETE, SHFILEOPSTRUCTW,
        };
        use windows_core::PCWSTR;

        let clean_path: PathBuf = {
            let raw = path.to_string_lossy();
            if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
                PathBuf::from(format!(r"\\{rest}"))
            } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
                PathBuf::from(rest)
            } else {
                path.to_path_buf()
            }
        };
        let mut wide: Vec<u16> = clean_path.as_os_str().encode_wide().collect();
        wide.push(0);
        wide.push(0);

        let mut op = SHFILEOPSTRUCTW {
            wFunc: FO_DELETE,
            pFrom: PCWSTR(wide.as_ptr()),
            fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT).0 as u16,
            ..Default::default()
        };
        let rc = unsafe { SHFileOperationW(&mut op) };
        if rc != 0 || op.fAnyOperationsAborted.as_bool() {
            return Err(i18n_err::fmt1(
                "error.extDownloadTrashFailed",
                format!("Win32 error {rc}"),
            ));
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("osascript")
            .arg("-e")
            .arg("on run argv")
            .arg("-e")
            .arg("tell application \"Finder\" to delete POSIX file (item 1 of argv)")
            .arg("-e")
            .arg("end run")
            .arg("--")
            .arg(path)
            .output()
            .map_err(|e| i18n_err::fmt1("error.extDownloadTrashFailed", e.to_string()))?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(i18n_err::fmt1("error.extDownloadTrashFailed", msg));
        }
        Ok(())
    }
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    {
        if let Ok(status) = std::process::Command::new("gio")
            .arg("trash")
            .arg("--")
            .arg(path)
            .status()
        {
            if status.success() {
                return Ok(());
            }
        }
        // FreeDesktop.org Trash fallback (never permanently delete).
        let xdg_data = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
            .ok_or_else(|| i18n_err::key("error.extDownloadTrashUnsupported"))?;
        let trash_files = xdg_data.join("Trash/files");
        let trash_info = xdg_data.join("Trash/info");
        fs::create_dir_all(&trash_files)
            .and_then(|()| fs::create_dir_all(&trash_info))
            .map_err(|e| i18n_err::fmt1("error.extDownloadTrashFailed", e.to_string()))?;
        let base_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("hghubx-download");
        let mut dest_name = base_name.to_string();
        let mut idx = 2u32;
        while trash_files.join(&dest_name).exists()
            || trash_info.join(format!("{dest_name}.trashinfo")).exists()
        {
            dest_name = format!("{base_name}.{idx}");
            idx += 1;
        }
        let abs = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        let encoded_path = percent_encoding::utf8_percent_encode(
            &abs.to_string_lossy(),
            percent_encoding::CONTROLS,
        )
        .to_string();
        let info_content = format!("[Trash Info]\nPath={encoded_path}\n");
        let info_path = trash_info.join(format!("{dest_name}.trashinfo"));
        let dest_path = trash_files.join(&dest_name);
        fs::write(&info_path, info_content)
            .map_err(|e| i18n_err::fmt1("error.extDownloadTrashFailed", e.to_string()))?;
        if let Err(err) = fs::rename(&abs, &dest_path) {
            let _ = fs::remove_file(&info_path);
            return Err(i18n_err::fmt1("error.extDownloadTrashFailed", err.to_string()));
        }
        Ok(())
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    )))]
    {
        let _ = path;
        Err(i18n_err::key("error.extDownloadTrashUnsupported"))
    }
}

#[tauri::command]
pub async fn download_remove(
    app: AppHandle,
    id: String,
    delete_local_files: Option<bool>,
) -> Result<(), String> {
    if delete_local_files.unwrap_or(false) {
        let maybe_target: Option<(PathBuf, PathBuf)> = {
            let st = lock_state();
            let dl_dir = resolve_download_dir_locked(&st);
            st.tasks
                .get(&id)
                .and_then(|t| t.output_path.as_ref())
                .map(|p| (PathBuf::from(p), dl_dir))
        };
        if let Some((target, dl_dir)) = maybe_target {
            if target.exists() {
                let cache_dir = resolve_cache_dir(&dl_dir);
                let canon_target = target.canonicalize().unwrap_or_else(|_| target.clone());
                let canon_dl = dl_dir.canonicalize().unwrap_or_else(|_| dl_dir.clone());
                let canon_cache = cache_dir.canonicalize().unwrap_or_else(|_| cache_dir.clone());
                if canon_target == canon_dl
                    || canon_target == canon_cache
                    || canon_target.parent().is_none()
                {
                    return Err(i18n_err::fmt1(
                        "error.extDownloadTrashFailed",
                        "refusing to delete root or download directory",
                    ));
                }
                tokio::task::spawn_blocking(move || move_path_to_trash(&target))
                    .await
                    .map_err(|e| i18n_err::fmt1("error.extDownloadTrashFailed", e.to_string()))??;
            }
        }
    }

    let mut st = lock_state();
    if let Some(job) = st.jobs.get(&id) {
        job.cancel.store(true, Ordering::Release);
    }
    if let Some(pending) = st.pending_transcodes.remove(&id) {
        pending.cancel.store(true, Ordering::Release);
    }
    if let Some(flag) = st.transcode_cancels.get(&id) {
        flag.store(true, Ordering::Release);
    }
    st.queue.retain(|q| q != &id);
    st.tasks.remove(&id);
    st.order.retain(|o| o != &id);
    persist_history_locked(&st);
    drop(st);
    let _ = app.emit("hg:download-removed", id);
    Ok(())
}

#[tauri::command]
pub fn download_reveal(app: AppHandle, id: String) -> Result<(), String> {
    let target_str = {
        let st = lock_state();
        st.tasks
            .get(&id)
            .and_then(|t| t.output_path.clone())
            .ok_or_else(|| i18n_err::key("error.extDownloadRevealMissing"))?
    };
    let path = PathBuf::from(&target_str);
    if !path.exists() {
        return Err(i18n_err::key("error.extDownloadRevealMissing"));
    }
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        if path.is_dir() {
            app.opener()
                .open_path(path.to_string_lossy().into_owned(), None::<&str>)
                .map_err(|e| i18n_err::fmt1("error.extDownloadRevealFailed", e.to_string()))?;
        } else {
            app.opener()
                .reveal_item_in_dir(&path)
                .map_err(|e| i18n_err::fmt1("error.extDownloadRevealFailed", e.to_string()))?;
        }
        Ok(())
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = app;
        Err(i18n_err::key("error.extDownloadRevealUnsupported"))
    }
}

fn refresh_default_download_dir(app: &AppHandle) {
    let resolved = app
        .path()
        .download_dir()
        .ok()
        .map(|d| d.join("HGhubX"));
    if let Some(dir) = resolved {
        let mut st = lock_state();
        st.default_download_dir = Some(dir);
    }
}

#[tauri::command]
pub async fn download_settings_get(app: AppHandle) -> Result<DownloadSettings, String> {
    refresh_default_download_dir(&app);
    let (dir, keep_cache, custom_ffmpeg) = {
        let st = lock_state();
        (
            resolve_download_dir_locked(&st),
            st.keep_episode_cache,
            st.custom_ffmpeg_path.clone(),
        )
    };
    tokio::task::spawn_blocking(move || {
        build_settings_snapshot(&dir, keep_cache, custom_ffmpeg.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn download_settings_set(
    settings: DownloadSettingsUpdate,
) -> Result<DownloadSettings, String> {
    let trimmed = settings.download_dir.trim().to_string();
    if trimmed.is_empty() {
        return Err(i18n_err::key("error.extDownloadInvalidDir"));
    }
    let dir = PathBuf::from(&trimmed);
    if !dir.is_absolute() {
        return Err(i18n_err::key("error.extDownloadInvalidDir"));
    }
    let dir_for_io = dir.clone();
    let ffmpeg_input = settings.ffmpeg_custom_path.clone();
    let validated_ffmpeg = tokio::task::spawn_blocking(move || -> Result<Option<Option<String>>, String> {
        fs::create_dir_all(&dir_for_io)
            .map_err(|e| i18n_err::fmt1("error.extDownloadInvalidDirDetail", e.to_string()))?;
        let Some(raw_ff) = ffmpeg_input else {
            return Ok(None);
        };
        let cleaned = raw_ff.trim().trim_matches('"').trim_matches('\'').trim().to_string();
        if cleaned.is_empty() {
            return Ok(Some(None));
        }
        if merge::resolve_custom_ffmpeg_candidate(&cleaned).is_none() {
            return Err(i18n_err::key("error.extDownloadInvalidFfmpegPath"));
        }
        Ok(Some(Some(cleaned)))
    })
    .await
    .map_err(|e| e.to_string())??;

    let (keep_cache, custom_ffmpeg) = {
        let mut st = lock_state();
        st.custom_download_dir = Some(dir.to_string_lossy().into_owned());
        if let Some(next_ff) = validated_ffmpeg {
            st.custom_ffmpeg_path = next_ff;
        }
        if let Some(keep) = settings.keep_episode_cache {
            st.keep_episode_cache = keep;
        }
        persist_settings_locked(&st);
        (st.keep_episode_cache, st.custom_ffmpeg_path.clone())
    };

    tokio::task::spawn_blocking(move || {
        build_settings_snapshot(&dir, keep_cache, custom_ffmpeg.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn download_open_cache_dir(app: AppHandle) -> Result<(), String> {
    refresh_default_download_dir(&app);
    let cache_dir = {
        let st = lock_state();
        resolve_cache_dir(&resolve_download_dir_locked(&st))
    };
    fs::create_dir_all(&cache_dir)
        .map_err(|e| i18n_err::fmt1("error.extDownloadRevealFailed", e.to_string()))?;
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        app.opener()
            .open_path(cache_dir.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|e| i18n_err::fmt1("error.extDownloadRevealFailed", e.to_string()))?;
        Ok(())
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = app;
        Err(i18n_err::key("error.extDownloadRevealUnsupported"))
    }
}
