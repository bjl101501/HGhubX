use crate::i18n_err;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ContainerKind {
    MpegTs,
    FragmentedMp4,
    StandardMp4,
    Unknown,
}

#[derive(Clone, Debug)]
pub(super) struct FfmpegDetection {
    pub(super) path: PathBuf,
    pub(super) source: &'static str, // "custom" | "auto"
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodePlan {
    pub target_width: u32,
    pub target_height: u32,
    pub target_fps: f64,
    pub target_video_codec: String,
    pub target_audio_rate: u32,
    pub target_audio_channels: u32,
    pub mismatched_count: usize,
    pub total_episodes: usize,
    pub reason_detail: String,
}

#[derive(Debug)]
pub(super) enum MergeOutcome {
    SingleFile {
        path: PathBuf,
        used_ffmpeg: bool,
    },
    NeedsTranscode {
        plan: TranscodePlan,
        ffmpeg_path: PathBuf,
    },
    FallbackDirectory {
        dir: PathBuf,
        reason: String,
    },
}

const TS_PACKET_SIZE: usize = 188;
const MPEG_CLOCK_MOD: u64 = 1u64 << 33;
const MPEG_CLOCK_MASK: u64 = MPEG_CLOCK_MOD - 1;

fn expand_ffmpeg_candidates_from_input(raw: &str) -> Vec<PathBuf> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'').trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let p = PathBuf::from(trimmed);
    let mut candidates = Vec::new();
    if p.is_file() {
        candidates.push(p);
    } else if p.is_dir() {
        #[cfg(target_os = "windows")]
        {
            candidates.push(p.join("ffmpeg.exe"));
            candidates.push(p.join("bin").join("ffmpeg.exe"));
            candidates.push(p.join("ffmpeg"));
            candidates.push(p.join("bin").join("ffmpeg"));
        }
        #[cfg(not(target_os = "windows"))]
        {
            candidates.push(p.join("ffmpeg"));
            candidates.push(p.join("bin").join("ffmpeg"));
        }
    }
    candidates
}

pub(super) fn resolve_custom_ffmpeg_candidate(raw: &str) -> Option<PathBuf> {
    expand_ffmpeg_candidates_from_input(raw)
        .into_iter()
        .find(|cand| cand.is_file() && probe_ffmpeg_binary(cand))
}

fn find_ffmpeg_in_path_env() -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    #[cfg(target_os = "windows")]
    let names: &[&str] = &["ffmpeg.exe", "ffmpeg.cmd", "ffmpeg.bat", "ffmpeg"];
    #[cfg(not(target_os = "windows"))]
    let names: &[&str] = &["ffmpeg"];

    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let cand = dir.join(name);
            if cand.is_file() && probe_ffmpeg_binary(&cand) {
                return Some(cand);
            }
        }
    }
    None
}

pub(super) fn detect_ffmpeg_with_custom(custom_path: Option<&str>) -> Option<FfmpegDetection> {
    if let Some(custom) = custom_path.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(resolved) = resolve_custom_ffmpeg_candidate(custom) {
            return Some(FfmpegDetection {
                path: resolved,
                source: "custom",
            });
        }
    }

    if let Ok(explicit) = std::env::var("HGHUBX_FFMPEG_PATH") {
        if let Some(resolved) = resolve_custom_ffmpeg_candidate(&explicit) {
            return Some(FfmpegDetection {
                path: resolved,
                source: "auto",
            });
        }
    }

    if let Some(from_path) = find_ffmpeg_in_path_env() {
        return Some(FfmpegDetection {
            path: from_path,
            source: "auto",
        });
    }

    let direct = PathBuf::from("ffmpeg");
    if probe_ffmpeg_binary(&direct) {
        return Some(FfmpegDetection {
            path: direct,
            source: "auto",
        });
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(Path::new(&local).join("Programs\\ffmpeg\\bin\\ffmpeg.exe"));
            candidates.push(Path::new(&local).join("Microsoft\\WinGet\\Links\\ffmpeg.exe"));
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            candidates.push(Path::new(&home).join("scoop\\shims\\ffmpeg.exe"));
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(Path::new(&pf).join("ffmpeg\\bin\\ffmpeg.exe"));
        }
        candidates.push(PathBuf::from("C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe"));
        candidates.push(PathBuf::from("C:\\ffmpeg\\bin\\ffmpeg.exe"));
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("ffmpeg.exe"));
                candidates.push(dir.join("bin\\ffmpeg.exe"));
                candidates.push(dir.join("ffmpeg\\bin\\ffmpeg.exe"));
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin/ffmpeg"));
        candidates.push(PathBuf::from("/usr/local/bin/ffmpeg"));
        candidates.push(PathBuf::from("/usr/bin/ffmpeg"));
    }

    candidates
        .into_iter()
        .find(|cand| cand.is_file() && probe_ffmpeg_binary(cand))
        .map(|path| FfmpegDetection {
            path,
            source: "auto",
        })
}

fn configure_silent_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

fn probe_ffmpeg_binary(path: &Path) -> bool {
    let mut cmd = Command::new(path);
    cmd.arg("-version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    configure_silent_command(&mut cmd);
    cmd.status().is_ok_and(|s| s.success())
}

fn run_cancellable_ffmpeg(
    cmd: &mut Command,
    cancel: Option<&AtomicBool>,
) -> Result<std::process::Output, String> {
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(i18n_err::key("error.extDownloadCancelled"));
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    configure_silent_command(cmd);

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });

    loop {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            return Err(i18n_err::key("error.extDownloadCancelled"));
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let stderr = stderr_handle
                    .and_then(|h| h.join().ok())
                    .unwrap_or_default();
                return Ok(std::process::Output {
                    status,
                    stdout: Vec::new(),
                    stderr,
                });
            }
            Ok(None) => {
                std::thread::sleep(std::time::Duration::from_millis(60));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = stderr_handle {
                    let _ = h.join();
                }
                return Err(e.to_string());
            }
        }
    }
}

pub(super) fn sniff_container(path: &Path) -> ContainerKind {
    let Ok(mut f) = File::open(path) else {
        return ContainerKind::Unknown;
    };
    let mut head = vec![0u8; 64 * 1024];
    let n = f.read(&mut head).unwrap_or(0);
    if n < 8 {
        return ContainerKind::Unknown;
    }
    head.truncate(n);

    if find_ts_alignment(&head).is_some() {
        return ContainerKind::MpegTs;
    }

    if let Ok(len) = f.metadata().map(|m| m.len()) {
        if is_iso_bmff_header(&head) {
            if has_top_level_moof(path, len).unwrap_or(false) {
                return ContainerKind::FragmentedMp4;
            }
            return ContainerKind::StandardMp4;
        }
    }
    ContainerKind::Unknown
}

fn find_ts_alignment(buf: &[u8]) -> Option<usize> {
    if buf.len() < TS_PACKET_SIZE * 3 {
        if buf.len() >= TS_PACKET_SIZE && buf[0] == 0x47 {
            if buf.len() < TS_PACKET_SIZE * 2 || buf[TS_PACKET_SIZE] == 0x47 {
                return Some(0);
            }
        }
        return None;
    }
    let limit = buf.len().saturating_sub(TS_PACKET_SIZE * 2).min(TS_PACKET_SIZE * 32);
    (0..limit).find(|&off| {
        buf[off] == 0x47
            && buf[off + TS_PACKET_SIZE] == 0x47
            && buf[off + TS_PACKET_SIZE * 2] == 0x47
    })
}

fn is_iso_bmff_header(buf: &[u8]) -> bool {
    buf.len() >= 8
        && matches!(
            &buf[4..8],
            b"ftyp" | b"styp" | b"moov" | b"free" | b"skip" | b"wide" | b"mdat" | b"moof"
        )
}

fn read_box_at(file: &mut File, offset: u64, file_len: u64) -> Result<Option<(u64, usize, [u8; 4])>, String> {
    if offset + 8 > file_len {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("seek: {e}"))?;
    let mut hdr = [0u8; 8];
    file.read_exact(&mut hdr).map_err(|e| format!("read: {e}"))?;
    let size32 = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
    let kind = [hdr[4], hdr[5], hdr[6], hdr[7]];
    let (box_size, hdr_size) = if size32 == 1 {
        if offset + 16 > file_len {
            return Ok(None);
        }
        let mut ext = [0u8; 8];
        file.read_exact(&mut ext).map_err(|e| format!("read ext: {e}"))?;
        (u64::from_be_bytes(ext), 16usize)
    } else if size32 == 0 {
        (file_len - offset, 8usize)
    } else {
        (size32, 8usize)
    };
    if box_size < hdr_size as u64 || offset + box_size > file_len {
        return Ok(None);
    }
    Ok(Some((box_size, hdr_size, kind)))
}

fn has_top_level_moof(path: &Path, file_len: u64) -> Result<bool, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut offset = 0u64;
    while offset < file_len {
        let Some((len, _hdr, kind)) = read_box_at(&mut f, offset, file_len)? else {
            break;
        };
        if &kind == b"moof" {
            return Ok(true);
        }
        offset += len;
    }
    Ok(false)
}

#[derive(Clone, Debug, Default)]
struct MediaProbeInfo {
    duration_secs: Option<f64>,
    video_codec: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    fps: Option<f64>,
    audio_codec: Option<String>,
    audio_rate: Option<u32>,
    audio_channels: Option<u32>,
    video_timescale: Option<u32>,
}

fn normalize_codec_name(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    match lower.as_str() {
        "hvc1" | "hev1" | "h265" | "hevc" => "hevc".to_string(),
        "avc1" | "avc3" | "h264" => "h264".to_string(),
        "av01" | "av1" => "av1".to_string(),
        "vp09" | "vp9" => "vp9".to_string(),
        "mp4a" | "aac" => "aac".to_string(),
        _ => lower,
    }
}

fn parse_hms_duration(raw: &str) -> Option<f64> {
    let mut parts = raw.trim().split(':');
    let h: f64 = parts.next()?.parse().ok()?;
    let m: f64 = parts.next()?.parse().ok()?;
    let s: f64 = parts.next()?.parse().ok()?;
    let total = h * 3600.0 + m * 60.0 + s;
    (total.is_finite() && total > 0.0).then_some(total)
}

fn probe_with_ffmpeg(ffmpeg: &Path, path: &Path) -> Option<MediaProbeInfo> {
    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-hide_banner")
        .arg("-i")
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    configure_silent_command(&mut cmd);

    let out = cmd.output().ok()?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    let mut info = MediaProbeInfo::default();

    for line in stderr.lines() {
        let trimmed = line.trim();
        if info.duration_secs.is_none() {
            if let Some(rest) = trimmed.strip_prefix("Duration:") {
                let dur_token = rest.split(',').next().unwrap_or("").trim();
                if let Some(secs) = parse_hms_duration(dur_token) {
                    info.duration_secs = Some(secs);
                }
            }
        }
        if trimmed.starts_with("Stream #") && trimmed.contains("Video:") && info.video_codec.is_none() {
            if let Some(after) = trimmed.split("Video:").nth(1) {
                let codec_tok = after
                    .split(|c: char| c == ',' || c == '(' || c.is_whitespace())
                    .find(|s| !s.is_empty())
                    .unwrap_or("");
                if !codec_tok.is_empty() {
                    info.video_codec = Some(normalize_codec_name(codec_tok));
                }
                for field in after.split(',') {
                    let f = field.trim();
                    if info.width.is_none() {
                        let dim_tok = f.split_whitespace().next().unwrap_or("");
                        if let Some((ws, hs)) = dim_tok.split_once('x') {
                            if let (Ok(w), Ok(h)) = (ws.parse::<u32>(), hs.parse::<u32>()) {
                                if (64..=16384).contains(&w) && (64..=16384).contains(&h) {
                                    info.width = Some(w);
                                    info.height = Some(h);
                                }
                            }
                        }
                    }
                    if info.fps.is_none() {
                        if let Some(fps_part) = f.strip_suffix("fps").or_else(|| f.strip_suffix("tbr")) {
                            if let Ok(fps) = fps_part.trim().parse::<f64>() {
                                if fps.is_finite() && (5.0..=240.0).contains(&fps) {
                                    info.fps = Some(fps);
                                }
                            }
                        }
                    }
                }
            }
        } else if trimmed.starts_with("Stream #") && trimmed.contains("Audio:") && info.audio_codec.is_none() {
            if let Some(after) = trimmed.split("Audio:").nth(1) {
                let codec_tok = after
                    .split(|c: char| c == ',' || c == '(' || c.is_whitespace())
                    .find(|s| !s.is_empty())
                    .unwrap_or("");
                if !codec_tok.is_empty() {
                    info.audio_codec = Some(normalize_codec_name(codec_tok));
                }
                for field in after.split(',') {
                    let f = field.trim();
                    if info.audio_rate.is_none() {
                        if let Some(hz_part) = f.strip_suffix("Hz") {
                            if let Ok(hz) = hz_part.trim().parse::<u32>() {
                                if (8000..=384_000).contains(&hz) {
                                    info.audio_rate = Some(hz);
                                }
                            }
                        }
                    }
                    if info.audio_channels.is_none() {
                        let lower = f.to_ascii_lowercase();
                        if lower.starts_with("stereo") || lower == "2 channels" {
                            info.audio_channels = Some(2);
                        } else if lower.starts_with("mono") || lower == "1 channels" {
                            info.audio_channels = Some(1);
                        } else if lower.starts_with("5.1") {
                            info.audio_channels = Some(6);
                        } else if lower.starts_with("7.1") {
                            info.audio_channels = Some(8);
                        }
                    }
                }
            }
        }
    }

    if info.duration_secs.is_some() || info.video_codec.is_some() || info.audio_codec.is_some() {
        Some(info)
    } else {
        None
    }
}

fn probe_mp4_basic_rust(path: &Path) -> Option<MediaProbeInfo> {
    let (_len, boxes) = collect_top_level_boxes_strict(path).ok()?;
    let moov_box = boxes.iter().find(|b| &b.kind == b"moov")?;
    if moov_box.size > 64 * 1024 * 1024 {
        return None;
    }
    let mut f = File::open(path).ok()?;
    let mut moov_bytes = vec![0u8; moov_box.size as usize];
    f.seek(SeekFrom::Start(moov_box.offset)).ok()?;
    f.read_exact(&mut moov_bytes).ok()?;

    let mut info = MediaProbeInfo::default();
    let moov_hdr = box_header_len(&moov_bytes).min(moov_bytes.len());
    let mut mvhd_dur: Option<f64> = None;
    let mut mehd_dur: Option<f64> = None;
    let mut mvhd_ts: u32 = 1000;
    let mut trak_durs: Vec<f64> = Vec::new();
    let mut track_timescales: HashMap<u32, u32> = HashMap::new();

    for (off, hdr, sz, kind) in iter_mem_boxes(&moov_bytes[moov_hdr..]) {
        let b = &moov_bytes[moov_hdr + off..moov_hdr + off + sz];
        if &kind == b"mvhd" && b.len() >= hdr + 24 {
            let ver = b[hdr];
            if ver == 1 && b.len() >= hdr + 32 {
                let ts = parse_u32_be(&b[hdr + 20..hdr + 24]);
                let dur = u64::from_be_bytes([
                    b[hdr + 24], b[hdr + 25], b[hdr + 26], b[hdr + 27],
                    b[hdr + 28], b[hdr + 29], b[hdr + 30], b[hdr + 31],
                ]);
                if ts > 0 {
                    mvhd_ts = ts;
                    if dur > 0 && dur != u64::MAX {
                        mvhd_dur = Some(dur as f64 / ts as f64);
                    }
                }
            } else if ver == 0 && b.len() >= hdr + 20 {
                let ts = parse_u32_be(&b[hdr + 12..hdr + 16]);
                let dur = parse_u32_be(&b[hdr + 16..hdr + 20]);
                if ts > 0 {
                    mvhd_ts = ts;
                    if dur > 0 && dur != u32::MAX {
                        mvhd_dur = Some(dur as f64 / ts as f64);
                    }
                }
            }
        } else if &kind == b"mvex" {
            for (mo, mh, ms, mk) in iter_mem_boxes(&b[hdr..]) {
                if &mk == b"mehd" && ms >= mh + 8 {
                    let p = &b[hdr + mo + mh..hdr + mo + ms];
                    let ver = p[0];
                    let dur = if ver == 1 && p.len() >= 12 {
                        u64::from_be_bytes([p[4], p[5], p[6], p[7], p[8], p[9], p[10], p[11]])
                    } else if p.len() >= 8 {
                        parse_u32_be(&p[4..8]) as u64
                    } else {
                        0
                    };
                    if dur > 0 && mvhd_ts > 0 {
                        mehd_dur = Some(dur as f64 / mvhd_ts as f64);
                    }
                }
            }
        } else if &kind == b"trak" {
            let mut tid = 0u32;
            let mut handler = [0u8; 4];
            let mut ts = 0u32;
            let mut md_dur = 0u64;
            let mut fourcc: Option<[u8; 4]> = None;
            for (to, th, tsz, tk) in iter_mem_boxes(&b[hdr..]) {
                let tb = &b[hdr + to..hdr + to + tsz];
                if &tk == b"tkhd" && tb.len() >= th + 24 {
                    let ver = tb[th];
                    let tid_off = if ver == 1 { th + 20 } else { th + 12 };
                    if tid_off + 4 <= tb.len() {
                        tid = parse_u32_be(&tb[tid_off..tid_off + 4]);
                    }
                } else if &tk == b"mdia" {
                    for (mo, mh, ms, mk) in iter_mem_boxes(&tb[th..]) {
                        let mb = &tb[th + mo..th + mo + ms];
                        if &mk == b"mdhd" && mb.len() >= mh + 20 {
                            let ver = mb[mh];
                            if ver == 1 && mb.len() >= mh + 32 {
                                ts = parse_u32_be(&mb[mh + 20..mh + 24]);
                                md_dur = u64::from_be_bytes([
                                    mb[mh + 24], mb[mh + 25], mb[mh + 26], mb[mh + 27],
                                    mb[mh + 28], mb[mh + 29], mb[mh + 30], mb[mh + 31],
                                ]);
                            } else if ver == 0 && mb.len() >= mh + 20 {
                                ts = parse_u32_be(&mb[mh + 12..mh + 16]);
                                md_dur = parse_u32_be(&mb[mh + 16..mh + 20]) as u64;
                            }
                        } else if &mk == b"hdlr" && mb.len() >= mh + 12 {
                            handler.copy_from_slice(&mb[mh + 8..mh + 12]);
                        } else if &mk == b"minf" {
                            for (no, nh, ns, nk) in iter_mem_boxes(&mb[mh..]) {
                                if &nk == b"stbl" {
                                    let sb = &mb[mh + no..mh + no + ns];
                                    for (so, sh, ss, sk) in iter_mem_boxes(&sb[nh..]) {
                                        if &sk == b"stsd" && ss >= sh + 16 {
                                            let sp = &sb[nh + so + sh..nh + so + ss];
                                            // FullBox(4) + entry_count(4) + first_entry_size(4) + first_entry_fourcc(4)
                                            if sp.len() >= 16 {
                                                fourcc = Some([sp[12], sp[13], sp[14], sp[15]]);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if tid > 0 && ts > 0 {
                track_timescales.insert(tid, ts);
            }
            if ts > 0 && md_dur > 0 && md_dur != u64::MAX && md_dur != u32::MAX as u64 {
                trak_durs.push(md_dur as f64 / ts as f64);
            }
            if &handler == b"vide" {
                if ts > 0 {
                    info.video_timescale = Some(ts);
                }
                if let Some(fc) = fourcc {
                    info.video_codec = Some(normalize_codec_name(&String::from_utf8_lossy(&fc)));
                }
            } else if &handler == b"soun" {
                if let Some(fc) = fourcc {
                    info.audio_codec = Some(normalize_codec_name(&String::from_utf8_lossy(&fc)));
                }
            }
        }
    }

    // For fragmented MP4s without accurate mvhd/mehd duration, compute duration from moof/trun.
    let has_moof = boxes.iter().any(|b| &b.kind == b"moof");
    let mut fmp4_dur: Option<f64> = None;
    if has_moof {
        let (_sigs, default_durs) = extract_moov_track_sigs_and_defaults(&moov_bytes);
        let mut track_total_ticks: HashMap<u32, u64> = HashMap::new();
        for b in &boxes {
            if &b.kind != b"moof" || b.size > 32 * 1024 * 1024 {
                continue;
            }
            let mut raw_moof = vec![0u8; b.size as usize];
            if f.seek(SeekFrom::Start(b.offset)).is_err() || f.read_exact(&mut raw_moof).is_err() {
                break;
            }
            let mhdr = box_header_len(&raw_moof);
            if raw_moof.len() <= mhdr {
                continue;
            }
            for (off, hdr, sz, kind) in iter_mem_boxes(&raw_moof[mhdr..]) {
                if &kind != b"traf" {
                    continue;
                }
                let traf_body = &raw_moof[mhdr + off + hdr..mhdr + off + sz];
                let mut tid = 0u32;
                let mut tfhd_dur: Option<u32> = None;
                let mut trun_ticks = 0u64;
                for (to, th, ts, tk) in iter_mem_boxes(traf_body) {
                    let p = &traf_body[to + th..to + ts];
                    if &tk == b"tfhd" && p.len() >= 8 {
                        let flags = u32::from_be_bytes([0, p[1], p[2], p[3]]);
                        tid = parse_u32_be(&p[4..8]);
                        let mut cur = 8usize;
                        if (flags & 0x01) != 0 {
                            cur += 8;
                        }
                        if (flags & 0x02) != 0 {
                            cur += 4;
                        }
                        if (flags & 0x08) != 0 && cur + 4 <= p.len() {
                            tfhd_dur = Some(parse_u32_be(&p[cur..cur + 4]));
                        }
                    } else if &tk == b"trun" && p.len() >= 8 {
                        let flags = u32::from_be_bytes([0, p[1], p[2], p[3]]);
                        let count = parse_u32_be(&p[4..8]);
                        let mut cur = 8usize;
                        if (flags & 0x0001) != 0 {
                            cur += 4;
                        }
                        if (flags & 0x0004) != 0 {
                            cur += 4;
                        }
                        if (flags & 0x0100) != 0 {
                            for _ in 0..count {
                                if cur + 4 > p.len() {
                                    break;
                                }
                                trun_ticks = trun_ticks.saturating_add(parse_u32_be(&p[cur..cur + 4]) as u64);
                                cur += 4;
                                if (flags & 0x0200) != 0 {
                                    cur += 4;
                                }
                                if (flags & 0x0400) != 0 {
                                    cur += 4;
                                }
                                if (flags & 0x0800) != 0 {
                                    cur += 4;
                                }
                            }
                        } else {
                            let per = tfhd_dur
                                .or_else(|| default_durs.get(&tid).copied())
                                .unwrap_or(0) as u64;
                            trun_ticks = trun_ticks.saturating_add(per.saturating_mul(count as u64));
                        }
                    }
                }
                if tid > 0 && trun_ticks > 0 {
                    *track_total_ticks.entry(tid).or_insert(0) += trun_ticks;
                }
            }
        }
        let max_frag_secs = track_total_ticks
            .into_iter()
            .filter_map(|(tid, ticks)| {
                let ts = *track_timescales.get(&tid)?;
                (ts > 0 && ticks > 0).then_some(ticks as f64 / ts as f64)
            })
            .fold(0.0_f64, f64::max);
        if max_frag_secs > 0.0 {
            fmp4_dur = Some(max_frag_secs);
        }
    }

    let max_trak_dur = trak_durs.into_iter().fold(0.0_f64, f64::max);
    info.duration_secs = fmp4_dur
        .or(mehd_dur)
        .or(mvhd_dur)
        .or((max_trak_dur > 0.0).then_some(max_trak_dur));
    Some(info)
}

fn probe_media_info(path: &Path, ffmpeg: Option<&Path>) -> MediaProbeInfo {
    let mut rust_info = match sniff_container(path) {
        ContainerKind::StandardMp4 | ContainerKind::FragmentedMp4 => {
            probe_mp4_basic_rust(path).unwrap_or_default()
        }
        ContainerKind::MpegTs => {
            let dur = scan_ts_file_span(path)
                .ok()
                .map(|s| ((s.max_ts - s.min_ts).max(0) as f64 + s.estimated_step as f64) / 90_000.0)
                .filter(|d| d.is_finite() && *d > 0.0);
            MediaProbeInfo {
                duration_secs: dur,
                ..MediaProbeInfo::default()
            }
        }
        ContainerKind::Unknown => MediaProbeInfo::default(),
    };

    if let Some(ff) = ffmpeg {
        if let Some(ff_info) = probe_with_ffmpeg(ff, path) {
            if ff_info.duration_secs.is_some() {
                rust_info.duration_secs = ff_info.duration_secs;
            }
            if ff_info.video_codec.is_some() {
                rust_info.video_codec = ff_info.video_codec;
            }
            if ff_info.width.is_some() {
                rust_info.width = ff_info.width;
            }
            if ff_info.height.is_some() {
                rust_info.height = ff_info.height;
            }
            if ff_info.fps.is_some() {
                rust_info.fps = ff_info.fps;
            }
            if ff_info.audio_codec.is_some() {
                rust_info.audio_codec = ff_info.audio_codec;
            }
            if ff_info.audio_rate.is_some() {
                rust_info.audio_rate = ff_info.audio_rate;
            }
            if ff_info.audio_channels.is_some() {
                rust_info.audio_channels = ff_info.audio_channels;
            }
        }
    }
    rust_info
}

fn mp4_files_share_identical_signatures(inputs: &[PathBuf]) -> bool {
    let mut expected: Option<Vec<Mp4TrackSignature>> = None;
    for p in inputs {
        let Ok((_len, boxes)) = collect_top_level_boxes_strict(p) else {
            return false;
        };
        let Some(moov_box) = boxes.iter().find(|b| &b.kind == b"moov") else {
            return false;
        };
        if moov_box.size > 32 * 1024 * 1024 {
            return false;
        }
        let Ok(mut f) = File::open(p) else {
            return false;
        };
        let mut moov_bytes = vec![0u8; moov_box.size as usize];
        if f.seek(SeekFrom::Start(moov_box.offset)).is_err() || f.read_exact(&mut moov_bytes).is_err() {
            return false;
        }
        let (sigs, _durs) = extract_moov_track_sigs_and_defaults(&moov_bytes);
        if sigs.is_empty() {
            return false;
        }
        match expected {
            None => expected = Some(sigs),
            Some(ref base) => {
                if base != &sigs {
                    return false;
                }
            }
        }
    }
    expected.is_some()
}

fn verify_mp4_structure(path: &Path, out_size: u64) -> Result<(), String> {
    let (_len, boxes) = collect_top_level_boxes_strict(path)?;
    let has_ftyp = boxes.iter().any(|b| &b.kind == b"ftyp");
    let has_moov = boxes.iter().any(|b| &b.kind == b"moov");
    let mdat_bytes: u64 = boxes
        .iter()
        .filter(|b| &b.kind == b"mdat")
        .map(|b| b.size)
        .sum();
    if !has_ftyp || !has_moov || mdat_bytes == 0 {
        return Err("merged MP4 is missing required ftyp/moov/mdat boxes".to_string());
    }
    if out_size > 1024 * 1024 && mdat_bytes < out_size.saturating_mul(45) / 100 {
        return Err("merged MP4 media payload is abnormally small".to_string());
    }
    Ok(())
}

fn verify_merged_output(
    inputs: &[PathBuf],
    output: &Path,
    expected_min_bytes: Option<u64>,
    expected_duration_secs: Option<f64>,
    ffmpeg: Option<&Path>,
) -> Result<(), String> {
    let out_size = fs::metadata(output)
        .map_err(|e| format!("missing merged output: {e}"))?
        .len();
    if out_size == 0 {
        return Err("merged output file is empty".to_string());
    }

    let total_input_bytes: u64 = inputs
        .iter()
        .filter_map(|p| fs::metadata(p).ok().map(|m| m.len()))
        .sum();

    if inputs.len() > 1 && total_input_bytes > 0 {
        let min_bytes = expected_min_bytes.unwrap_or_else(|| total_input_bytes.saturating_mul(70) / 100);
        if out_size < min_bytes {
            return Err(format!(
                "merged output truncated ({out_size} bytes vs {total_input_bytes} input bytes)"
            ));
        }
    } else if total_input_bytes > 64 * 1024 {
        let min_bytes = expected_min_bytes.unwrap_or_else(|| total_input_bytes.saturating_mul(60) / 100);
        if out_size < min_bytes {
            return Err(format!(
                "remuxed output truncated ({out_size} bytes vs {total_input_bytes} input bytes)"
            ));
        }
    }

    let ext = output
        .extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if ext == "mp4" || ext == "m4v" || ext == "mov" {
        verify_mp4_structure(output, out_size)?;
    } else if ext == "ts" {
        if sniff_container(output) != ContainerKind::MpegTs {
            return Err("merged TS output failed sync check".to_string());
        }
    }

    if let Some(exp_dur) = expected_duration_secs.filter(|d| d.is_finite() && *d >= 5.0) {
        let probed = probe_media_info(output, ffmpeg);
        if let Some(actual_dur) = probed.duration_secs.filter(|d| d.is_finite() && *d > 0.0) {
            let min_allowed = (exp_dur * 0.70 - 3.0).max(1.0);
            let max_allowed = exp_dur * 1.35 + 15.0;
            if actual_dur < min_allowed || actual_dur > max_allowed {
                return Err(format!(
                    "merged duration mismatch ({actual_dur:.1}s vs expected {exp_dur:.1}s)"
                ));
            }
        }
        if ffmpeg.is_some() && probed.video_codec.is_none() && probed.audio_codec.is_none() {
            return Err("merged output has no readable audio or video streams".to_string());
        }
    }
    Ok(())
}

fn run_ffmpeg_single_remux_once(
    ffmpeg: &Path,
    video_path: &Path,
    audio_path: Option<&Path>,
    output_mp4: &Path,
    is_ts_input: bool,
    use_adts_bsf: bool,
    hevc_tag: bool,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-y").arg("-v").arg("error");
    if is_ts_input {
        cmd.arg("-fflags").arg("+genpts");
    }
    cmd.arg("-i").arg(video_path);
    if let Some(audio) = audio_path {
        cmd.arg("-i").arg(audio);
    }
    cmd.arg("-c").arg("copy");
    if audio_path.is_some() {
        cmd.arg("-map").arg("0:v:0").arg("-map").arg("1:a:0");
    } else {
        cmd.arg("-map").arg("0:v:0?").arg("-map").arg("0:a:0?");
    }
    if use_adts_bsf {
        cmd.arg("-bsf:a").arg("aac_adtstoasc");
    }
    if hevc_tag {
        cmd.arg("-tag:v").arg("hvc1");
    }
    cmd.arg("-movflags").arg("+faststart").arg(output_mp4);

    let out = match run_cancellable_ffmpeg(&mut cmd, cancel) {
        Ok(o) => o,
        Err(e) => {
            let _ = fs::remove_file(output_mp4);
            return Err(e);
        }
    };
    if out.status.success() && output_mp4.is_file() {
        return Ok(());
    }
    let _ = fs::remove_file(output_mp4);
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if err.is_empty() {
        "ffmpeg remux failed".to_string()
    } else {
        err
    })
}

pub(super) fn remux_single_with_ffmpeg_if_possible(
    ffmpeg: &Path,
    video_path: &Path,
    audio_path: Option<&Path>,
    output_mp4: &Path,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let is_ts = sniff_container(video_path) == ContainerKind::MpegTs;
    let probe = probe_media_info(video_path, Some(ffmpeg));
    let is_hevc = probe.video_codec.as_deref() == Some("hevc");
    let mut inputs = vec![video_path.to_path_buf()];
    if let Some(audio) = audio_path {
        inputs.push(audio.to_path_buf());
    }

    let first_res = run_ffmpeg_single_remux_once(
        ffmpeg, video_path, audio_path, output_mp4, is_ts, is_ts, is_hevc, cancel,
    );
    let run_res = match first_res {
        Ok(()) => Ok(()),
        Err(first_err) if is_ts && !cancel.is_some_and(|c| c.load(Ordering::Acquire)) => {
            // Retry without aac_adtstoasc in case the stream has no audio or non-AAC audio.
            run_ffmpeg_single_remux_once(
                ffmpeg, video_path, audio_path, output_mp4, is_ts, false, is_hevc, cancel,
            )
            .map_err(|_| first_err)
        }
        Err(e) => Err(e),
    };
    run_res?;

    if let Err(err) = verify_merged_output(&inputs, output_mp4, None, probe.duration_secs, Some(ffmpeg)) {
        let _ = fs::remove_file(output_mp4);
        return Err(err);
    }
    Ok(())
}

fn write_ffmpeg_concat_list(list_path: &Path, inputs: &[PathBuf]) -> Result<(), String> {
    let mut list_content = String::new();
    for p in inputs {
        let abs = p.canonicalize().unwrap_or_else(|_| p.clone());
        let raw = abs.to_string_lossy();
        let clean = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{rest}")
        } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
            rest.to_string()
        } else {
            raw.into_owned()
        };
        let normalized = clean.replace('\\', "/");
        let escaped = normalized.replace('\'', "'\\''");
        list_content.push_str(&format!("file '{escaped}'\n"));
    }
    fs::write(list_path, list_content).map_err(|e| e.to_string())
}

fn run_ffmpeg_concat_once(
    ffmpeg: &Path,
    list_path: &Path,
    output_mp4: &Path,
    is_ts_input: bool,
    bsf_adts: bool,
    hevc_tag: bool,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-y").arg("-v").arg("error");
    // Only synthesize missing PTS for MPEG-TS inputs; +genpts on MP4/HEVC with B-frames breaks timestamps.
    if is_ts_input {
        cmd.arg("-fflags").arg("+genpts");
    }
    cmd.arg("-f")
        .arg("concat")
        .arg("-safe")
        .arg("0")
        .arg("-i")
        .arg(list_path)
        .arg("-map")
        .arg("0:v:0?")
        .arg("-map")
        .arg("0:a:0?")
        .arg("-c")
        .arg("copy");
    if bsf_adts {
        cmd.arg("-bsf:a").arg("aac_adtstoasc");
    }
    if hevc_tag {
        cmd.arg("-tag:v").arg("hvc1");
    }
    cmd.arg("-movflags").arg("+faststart").arg(output_mp4);

    let out = match run_cancellable_ffmpeg(&mut cmd, cancel) {
        Ok(o) => o,
        Err(e) => {
            let _ = fs::remove_file(output_mp4);
            return Err(e);
        }
    };
    if out.status.success() && output_mp4.is_file() {
        return Ok(());
    }
    let _ = fs::remove_file(output_mp4);
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if err.is_empty() {
        "ffmpeg concat failed".to_string()
    } else {
        err
    })
}

fn run_ffmpeg_concat(
    ffmpeg: &Path,
    inputs: &[PathBuf],
    output_mp4: &Path,
    temp_dir: &Path,
    is_ts_input: bool,
    hevc_tag: bool,
    expected_duration_secs: Option<f64>,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let _ = fs::create_dir_all(temp_dir);
    let list_path = temp_dir.join(format!(
        ".hgdl-concat-{}-{}.txt",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    write_ffmpeg_concat_list(&list_path, inputs)?;

    let first_res = run_ffmpeg_concat_once(
        ffmpeg, &list_path, output_mp4, is_ts_input, is_ts_input, hevc_tag, cancel,
    );
    let run_res = match first_res {
        Ok(()) => Ok(()),
        Err(first_err) if is_ts_input && !cancel.is_some_and(|c| c.load(Ordering::Acquire)) => {
            run_ffmpeg_concat_once(ffmpeg, &list_path, output_mp4, is_ts_input, false, hevc_tag, cancel)
                .map_err(|_| first_err)
        }
        Err(e) => Err(e),
    };
    let _ = fs::remove_file(&list_path);
    run_res?;

    if let Err(err) = verify_merged_output(inputs, output_mp4, None, expected_duration_secs, Some(ffmpeg)) {
        let _ = fs::remove_file(output_mp4);
        return Err(err);
    }
    Ok(())
}

fn run_ffmpeg_episode_to_normalized_ts(
    ffmpeg: &Path,
    input: &Path,
    output_ts: &Path,
    video_codec: &str,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let is_ts = sniff_container(input) == ContainerKind::MpegTs;
    let bsf = if is_ts {
        None
    } else if video_codec == "hevc" {
        Some("hevc_mp4toannexb")
    } else if video_codec == "h264" {
        Some("h264_mp4toannexb")
    } else {
        None
    };

    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-y")
        .arg("-v")
        .arg("error")
        .arg("-i")
        .arg(input)
        .arg("-map")
        .arg("0:v:0?")
        .arg("-map")
        .arg("0:a:0?")
        .arg("-c")
        .arg("copy");
    if let Some(filter) = bsf {
        cmd.arg("-bsf:v").arg(filter);
    }
    cmd.arg("-mpegts_copyts")
        .arg("0")
        .arg("-f")
        .arg("mpegts")
        .arg(output_ts);

    let out = match run_cancellable_ffmpeg(&mut cmd, cancel) {
        Ok(o) => o,
        Err(e) => {
            let _ = fs::remove_file(output_ts);
            return Err(e);
        }
    };
    if out.status.success() && output_ts.is_file() && fs::metadata(output_ts).is_ok_and(|m| m.len() > 0) {
        return Ok(());
    }
    let _ = fs::remove_file(output_ts);
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if err.is_empty() {
        "ffmpeg TS normalization failed".to_string()
    } else {
        err
    })
}

fn run_ffmpeg_episode_to_normalized_mp4(
    ffmpeg: &Path,
    input: &Path,
    output_mp4: &Path,
    hevc_tag: bool,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-y")
        .arg("-v")
        .arg("error")
        .arg("-i")
        .arg(input)
        .arg("-map")
        .arg("0:v:0?")
        .arg("-map")
        .arg("0:a:0?")
        .arg("-c")
        .arg("copy")
        .arg("-video_track_timescale")
        .arg("90000")
        .arg("-avoid_negative_ts")
        .arg("make_zero");
    if hevc_tag {
        cmd.arg("-tag:v").arg("hvc1");
    }
    cmd.arg("-movflags").arg("+faststart").arg(output_mp4);

    let out = match run_cancellable_ffmpeg(&mut cmd, cancel) {
        Ok(o) => o,
        Err(e) => {
            let _ = fs::remove_file(output_mp4);
            return Err(e);
        }
    };
    if out.status.success() && output_mp4.is_file() && fs::metadata(output_mp4).is_ok_and(|m| m.len() > 0) {
        return Ok(());
    }
    let _ = fs::remove_file(output_mp4);
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if err.is_empty() {
        "ffmpeg MP4 timescale normalization failed".to_string()
    } else {
        err
    })
}

fn merge_via_normalized_ts_and_remux(
    ffmpeg: &Path,
    episode_files: &[PathBuf],
    output_mp4: &Path,
    temp_dir: &Path,
    video_codec: &str,
    expected_duration_secs: Option<f64>,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let _ = fs::create_dir_all(temp_dir);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let mut temp_ts_files: Vec<PathBuf> = Vec::with_capacity(episode_files.len());
    let mut norm_inputs: Vec<PathBuf> = Vec::with_capacity(episode_files.len());

    let cleanup = |temps: &[PathBuf], merged_ts: Option<&Path>| {
        for p in temps {
            let _ = fs::remove_file(p);
        }
        if let Some(m) = merged_ts {
            let _ = fs::remove_file(m);
        }
    };

    for (idx, ep) in episode_files.iter().enumerate() {
        let tmp = temp_dir.join(format!(".hgdl-norm-{pid}-{stamp}-{idx}.ts"));
        if let Err(err) = run_ffmpeg_episode_to_normalized_ts(ffmpeg, ep, &tmp, video_codec, cancel) {
            cleanup(&temp_ts_files, None);
            return Err(err);
        }
        temp_ts_files.push(tmp.clone());
        norm_inputs.push(tmp);
    }

    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        cleanup(&temp_ts_files, None);
        return Err(i18n_err::key("error.extDownloadCancelled"));
    }

    let tmp_merged_ts = temp_dir.join(format!(".hgdl-norm-merged-{pid}-{stamp}.ts"));
    let expected_non_null = match merge_mpeg_ts_files(&norm_inputs, &tmp_merged_ts) {
        Ok(bytes) => bytes,
        Err(err) => {
            cleanup(&temp_ts_files, Some(&tmp_merged_ts));
            return Err(err);
        }
    };

    let hevc_tag = video_codec == "hevc";
    let first_remux = run_ffmpeg_single_remux_once(
        ffmpeg, &tmp_merged_ts, None, output_mp4, true, true, hevc_tag, cancel,
    );
    let remux_res = match first_remux {
        Ok(()) => Ok(()),
        Err(first_err) if !cancel.is_some_and(|c| c.load(Ordering::Acquire)) => {
            run_ffmpeg_single_remux_once(
                ffmpeg, &tmp_merged_ts, None, output_mp4, true, false, hevc_tag, cancel,
            )
            .map_err(|_| first_err)
        }
        Err(e) => Err(e),
    };
    cleanup(&temp_ts_files, Some(&tmp_merged_ts));
    remux_res?;

    let min_mp4_bytes = expected_non_null.saturating_mul(70) / 100;
    if let Err(err) = verify_merged_output(
        episode_files,
        output_mp4,
        Some(min_mp4_bytes),
        expected_duration_secs,
        Some(ffmpeg),
    ) {
        let _ = fs::remove_file(output_mp4);
        return Err(err);
    }
    Ok(())
}

fn merge_via_normalized_mp4_concat(
    ffmpeg: &Path,
    episode_files: &[PathBuf],
    output_mp4: &Path,
    temp_dir: &Path,
    hevc_tag: bool,
    expected_duration_secs: Option<f64>,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let _ = fs::create_dir_all(temp_dir);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let mut norm_files: Vec<PathBuf> = Vec::with_capacity(episode_files.len());

    for (idx, ep) in episode_files.iter().enumerate() {
        let tmp = temp_dir.join(format!(".hgdl-norm-{pid}-{stamp}-{idx}.mp4"));
        if let Err(err) = run_ffmpeg_episode_to_normalized_mp4(ffmpeg, ep, &tmp, hevc_tag, cancel) {
            for p in &norm_files {
                let _ = fs::remove_file(p);
            }
            return Err(err);
        }
        norm_files.push(tmp);
    }

    let res = run_ffmpeg_concat(
        ffmpeg,
        &norm_files,
        output_mp4,
        temp_dir,
        false,
        hevc_tag,
        expected_duration_secs,
        cancel,
    );
    for p in &norm_files {
        let _ = fs::remove_file(p);
    }
    res
}

pub(super) fn merge_episode_files(
    episode_files: &[PathBuf],
    output_base_without_ext: &Path,
    work_dir: &Path,
    fallback_dir: &Path,
    ffmpeg_custom_path: Option<&str>,
    keep_source_files: bool,
    cancel: Option<&AtomicBool>,
) -> Result<MergeOutcome, String> {
    if episode_files.is_empty() {
        return Err(i18n_err::key("error.extDownloadNoSegments"));
    }
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(i18n_err::key("error.extDownloadCancelled"));
    }
    if episode_files.len() == 1 {
        let src = &episode_files[0];
        let ext = src.extension().and_then(|s| s.to_str()).unwrap_or("mp4");
        let dst = output_base_without_ext.with_extension(ext);
        if dst != *src {
            export_file(src, &dst, keep_source_files)?;
        }
        return Ok(MergeOutcome::SingleFile {
            path: dst,
            used_ffmpeg: false,
        });
    }

    let kinds: Vec<ContainerKind> = episode_files.iter().map(|p| sniff_container(p)).collect();
    let all_ts = kinds.iter().all(|k| *k == ContainerKind::MpegTs);
    let all_fmp4 = kinds.iter().all(|k| *k == ContainerKind::FragmentedMp4);
    let all_std_mp4 = kinds.iter().all(|k| *k == ContainerKind::StandardMp4);
    let all_mp4 = kinds
        .iter()
        .all(|k| matches!(k, ContainerKind::StandardMp4 | ContainerKind::FragmentedMp4));

    let detected_ffmpeg = detect_ffmpeg_with_custom(ffmpeg_custom_path);
    let ff_path = detected_ffmpeg.as_ref().map(|d| d.path.as_path());
    let probes: Vec<MediaProbeInfo> = episode_files
        .iter()
        .map(|p| probe_media_info(p, ff_path))
        .collect();

    let expected_duration_secs = if probes.iter().all(|p| p.duration_secs.is_some_and(|d| d > 0.0)) {
        Some(probes.iter().filter_map(|p| p.duration_secs).sum::<f64>())
    } else {
        None
    };

    let first_vcodec = probes.first().and_then(|p| p.video_codec.clone());
    let same_vcodec = match first_vcodec.as_deref() {
        Some(vc) => probes.iter().all(|p| p.video_codec.as_deref().is_none_or(|c| c == vc)),
        None => true,
    };
    let is_hevc_series = same_vcodec && first_vcodec.as_deref() == Some("hevc");
    let same_dimensions = match (
        probes.first().and_then(|p| p.width),
        probes.first().and_then(|p| p.height),
    ) {
        (Some(w0), Some(h0)) => probes
            .iter()
            .all(|p| p.width.is_none_or(|w| w == w0) && p.height.is_none_or(|h| h == h0)),
        _ => true,
    };
    let same_audio = match (
        probes.first().and_then(|p| p.audio_codec.as_deref()),
        probes.first().and_then(|p| p.audio_rate),
        probes.first().and_then(|p| p.audio_channels),
    ) {
        (Some(ac0), ar0, ch0) => probes.iter().all(|p| {
            p.audio_codec.as_deref().is_none_or(|c| c == ac0)
                && ar0.is_none_or(|r0| p.audio_rate.is_none_or(|r| r == r0))
                && ch0.is_none_or(|c0| p.audio_channels.is_none_or(|c| c == c0))
        }),
        _ => true,
    };
    let streams_compatible = same_vcodec && same_dimensions && same_audio;

    let mut last_err: Option<String> = None;

    if let Some(ref det) = detected_ffmpeg {
        let target_mp4 = output_base_without_ext.with_extension("mp4");

        // Direct FFmpeg concat is only safe when inputs are TS or share identical MP4 track signatures
        // (codec, resolution, timescale, stsd extradata). Mismatched MP4 timescales/hvcC corrupt durations.
        let can_direct_concat = if all_ts {
            streams_compatible
        } else if all_std_mp4 || all_fmp4 {
            streams_compatible && mp4_files_share_identical_signatures(episode_files)
        } else {
            false
        };

        if can_direct_concat {
            match run_ffmpeg_concat(
                &det.path,
                episode_files,
                &target_mp4,
                work_dir,
                all_ts,
                is_hevc_series,
                expected_duration_secs,
                cancel,
            ) {
                Ok(()) => {
                    return Ok(MergeOutcome::SingleFile {
                        path: target_mp4,
                        used_ffmpeg: true,
                    });
                }
                Err(err) => {
                    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                        return Err(i18n_err::key("error.extDownloadCancelled"));
                    }
                    last_err = Some(err);
                }
            }
        }

        // For TS inputs whose direct concat failed or violated duration/size checks,
        // rebuild a cleanly resynced & timestamp-rebased TS stream, then remux to MP4.
        if all_ts && streams_compatible {
            let _ = fs::create_dir_all(work_dir);
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let tmp_ts = work_dir.join(format!(
                ".hgdl-merge-{}-{stamp}.tmp-merge.ts",
                std::process::id()
            ));
            match merge_mpeg_ts_files(episode_files, &tmp_ts) {
                Ok(expected_non_null) => {
                    let min_mp4_bytes = expected_non_null.saturating_mul(75) / 100;
                    let remux_ok = remux_single_with_ffmpeg_if_possible(
                        &det.path,
                        &tmp_ts,
                        None,
                        &target_mp4,
                        cancel,
                    )
                    .and_then(|()| {
                        verify_merged_output(
                            episode_files,
                            &target_mp4,
                            Some(min_mp4_bytes),
                            expected_duration_secs,
                            Some(&det.path),
                        )
                    });
                    let _ = fs::remove_file(&tmp_ts);
                    match remux_ok {
                        Ok(()) => {
                            return Ok(MergeOutcome::SingleFile {
                                path: target_mp4,
                                used_ffmpeg: true,
                            });
                        }
                        Err(err) => {
                            let _ = fs::remove_file(&target_mp4);
                            if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                                return Err(i18n_err::key("error.extDownloadCancelled"));
                            }
                            last_err = Some(err);
                        }
                    }
                }
                Err(err) => {
                    let _ = fs::remove_file(&tmp_ts);
                    last_err = Some(err);
                }
            }
        }

        // For HEVC / H.264 MP4/fMP4 (or mixed TS+MP4) with differing timescales, edit lists,
        // or hvcC/avcC headers: normalize each episode losslessly to 90kHz Annex-B TS,
        // merge with monotonic timestamp rebasing, then remux cleanly to MP4.
        if !all_ts && streams_compatible {
            if let Some(vc) = first_vcodec.as_deref().filter(|c| *c == "hevc" || *c == "h264") {
                match merge_via_normalized_ts_and_remux(
                    &det.path,
                    episode_files,
                    &target_mp4,
                    work_dir,
                    vc,
                    expected_duration_secs,
                    cancel,
                ) {
                    Ok(()) => {
                        return Ok(MergeOutcome::SingleFile {
                            path: target_mp4,
                            used_ffmpeg: true,
                        });
                    }
                    Err(err) => {
                        let _ = fs::remove_file(&target_mp4);
                        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                            return Err(i18n_err::key("error.extDownloadCancelled"));
                        }
                        last_err = Some(err);
                    }
                }
            }
            if all_mp4 {
                match merge_via_normalized_mp4_concat(
                    &det.path,
                    episode_files,
                    &target_mp4,
                    work_dir,
                    is_hevc_series,
                    expected_duration_secs,
                    cancel,
                ) {
                    Ok(()) => {
                        return Ok(MergeOutcome::SingleFile {
                            path: target_mp4,
                            used_ffmpeg: true,
                        });
                    }
                    Err(err) => {
                        let _ = fs::remove_file(&target_mp4);
                        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                            return Err(i18n_err::key("error.extDownloadCancelled"));
                        }
                        last_err = Some(err);
                    }
                }
            }
        } else if !streams_compatible {
            last_err = Some("episode codecs, resolutions, or audio parameters differ".to_string());
        }
    }

    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(i18n_err::key("error.extDownloadCancelled"));
    }

    let rust_res = if !streams_compatible {
        Err(last_err.unwrap_or_else(|| "episode codecs, resolutions, or audio parameters differ".to_string()))
    } else if all_ts {
        let target_ts = output_base_without_ext.with_extension("ts");
        merge_mpeg_ts_files(episode_files, &target_ts).and_then(|expected_non_null| {
            let min_ts_bytes = expected_non_null.saturating_mul(85) / 100;
            verify_merged_output(
                episode_files,
                &target_ts,
                Some(min_ts_bytes),
                expected_duration_secs,
                ff_path,
            )
            .map(|()| target_ts.clone())
        }).map_err(|err| {
            let _ = fs::remove_file(&target_ts);
            err
        })
    } else if all_fmp4 {
        let target_mp4 = output_base_without_ext.with_extension("mp4");
        merge_fmp4_files(episode_files, &target_mp4).and_then(|()| {
            verify_merged_output(
                episode_files,
                &target_mp4,
                None,
                expected_duration_secs,
                ff_path,
            )
            .map(|()| target_mp4.clone())
        }).map_err(|err| {
            let _ = fs::remove_file(&target_mp4);
            err
        })
    } else if all_std_mp4 {
        let target_mp4 = output_base_without_ext.with_extension("mp4");
        merge_standard_mp4_to_fmp4(episode_files, &target_mp4).and_then(|()| {
            verify_merged_output(
                episode_files,
                &target_mp4,
                None,
                expected_duration_secs,
                ff_path,
            )
            .map(|()| target_mp4.clone())
        }).map_err(|err| {
            let _ = fs::remove_file(&target_mp4);
            err
        })
    } else {
        Err(last_err.unwrap_or_else(|| "mixed or unknown container formats".to_string()))
    };

    match rust_res {
        Ok(merged_path) => Ok(MergeOutcome::SingleFile {
            path: merged_path,
            used_ffmpeg: false,
        }),
        Err(reason) => {
            if let Some(det) = detected_ffmpeg {
                let plan = build_transcode_plan(&probes, Some(&det.path), &reason);
                return Ok(MergeOutcome::NeedsTranscode {
                    plan,
                    ffmpeg_path: det.path,
                });
            }
            fs::create_dir_all(fallback_dir)
                .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
            for src in episode_files {
                if let Some(name) = src.file_name() {
                    let dst = fallback_dir.join(name);
                    if dst != *src {
                        export_file(src, &dst, keep_source_files)?;
                    }
                }
            }
            Ok(MergeOutcome::FallbackDirectory {
                dir: fallback_dir.to_path_buf(),
                reason,
            })
        }
    }
}

fn query_ffmpeg_encoders(ffmpeg: &Path) -> HashSet<String> {
    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-hide_banner")
        .arg("-encoders")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    configure_silent_command(&mut cmd);
    let Ok(out) = cmd.output() else {
        return HashSet::new();
    };
    if !out.status.success() {
        return HashSet::new();
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    stdout
        .lines()
        .filter_map(|line| line.split_whitespace().nth(1).map(str::to_string))
        .collect()
}

fn preferred_video_encoders(target_codec: &str) -> &'static [&'static str] {
    #[cfg(target_os = "macos")]
    {
        if target_codec == "hevc" {
            &["hevc_videotoolbox", "libx265"]
        } else {
            &["h264_videotoolbox", "libx264"]
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if target_codec == "hevc" {
            &["hevc_nvenc", "hevc_qsv", "hevc_amf", "libx265"]
        } else {
            &["h264_nvenc", "h264_qsv", "h264_amf", "libx264"]
        }
    }
}

fn select_video_encoder_chain(
    target_codec: &str,
    available: &HashSet<String>,
) -> Vec<&'static str> {
    let cpu_fallback = if target_codec == "hevc" {
        "libx265"
    } else {
        "libx264"
    };
    let mut chain: Vec<&'static str> = preferred_video_encoders(target_codec)
        .iter()
        .copied()
        .filter(|enc| available.is_empty() || available.contains(*enc))
        .collect();
    if !chain.contains(&cpu_fallback) {
        chain.push(cpu_fallback);
    }
    chain
}

fn apply_video_encoder_args(cmd: &mut Command, encoder: &str) {
    match encoder {
        "hevc_nvenc" => {
            cmd.arg("-c:v")
                .arg("hevc_nvenc")
                .arg("-preset")
                .arg("p4")
                .arg("-rc")
                .arg("vbr")
                .arg("-cq")
                .arg("20")
                .arg("-b:v")
                .arg("0")
                .arg("-tag:v")
                .arg("hvc1");
        }
        "hevc_qsv" => {
            cmd.arg("-c:v")
                .arg("hevc_qsv")
                .arg("-preset")
                .arg("medium")
                .arg("-global_quality")
                .arg("20")
                .arg("-tag:v")
                .arg("hvc1");
        }
        "hevc_amf" => {
            cmd.arg("-c:v")
                .arg("hevc_amf")
                .arg("-quality")
                .arg("balanced")
                .arg("-rc")
                .arg("cqp")
                .arg("-qp_i")
                .arg("20")
                .arg("-qp_p")
                .arg("20")
                .arg("-tag:v")
                .arg("hvc1");
        }
        "hevc_videotoolbox" => {
            cmd.arg("-c:v")
                .arg("hevc_videotoolbox")
                .arg("-q:v")
                .arg("65")
                .arg("-tag:v")
                .arg("hvc1");
        }
        "libx265" => {
            cmd.arg("-c:v")
                .arg("libx265")
                .arg("-crf")
                .arg("20")
                .arg("-preset")
                .arg("fast")
                .arg("-tag:v")
                .arg("hvc1");
        }
        "h264_nvenc" => {
            cmd.arg("-c:v")
                .arg("h264_nvenc")
                .arg("-preset")
                .arg("p4")
                .arg("-rc")
                .arg("vbr")
                .arg("-cq")
                .arg("19")
                .arg("-b:v")
                .arg("0");
        }
        "h264_qsv" => {
            cmd.arg("-c:v")
                .arg("h264_qsv")
                .arg("-preset")
                .arg("medium")
                .arg("-global_quality")
                .arg("19");
        }
        "h264_amf" => {
            cmd.arg("-c:v")
                .arg("h264_amf")
                .arg("-quality")
                .arg("balanced")
                .arg("-rc")
                .arg("cqp")
                .arg("-qp_i")
                .arg("19")
                .arg("-qp_p")
                .arg("19");
        }
        "h264_videotoolbox" => {
            cmd.arg("-c:v").arg("h264_videotoolbox").arg("-q:v").arg("65");
        }
        _ => {
            cmd.arg("-c:v")
                .arg("libx264")
                .arg("-crf")
                .arg("18")
                .arg("-preset")
                .arg("veryfast");
        }
    }
}

fn round_even_dim(val: u32, fallback: u32) -> u32 {
    let v = if val >= 64 { val } else { fallback };
    let even = (v / 2) * 2;
    even.max(64)
}

fn normalize_target_fps(raw: Option<f64>) -> f64 {
    let Some(fps) = raw.filter(|f| f.is_finite() && *f > 0.0) else {
        return 30.0;
    };
    let clamped = fps.clamp(24.0, 60.0);
    if (clamped - 23.976).abs() < 0.05 {
        24.0
    } else if (clamped - 29.97).abs() < 0.05 {
        30.0
    } else if (clamped - 59.94).abs() < 0.05 {
        60.0
    } else {
        (clamped * 100.0).round() / 100.0
    }
}

fn probe_matches_plan(p: &MediaProbeInfo, plan: &TranscodePlan) -> bool {
    let codec_ok = p.video_codec.as_deref() == Some(plan.target_video_codec.as_str());
    let dim_ok = p.width == Some(plan.target_width) && p.height == Some(plan.target_height);
    let fps_ok = p.fps.is_none_or(|f| (f - plan.target_fps).abs() <= 0.6);
    let audio_ok = match p.audio_codec.as_deref() {
        Some(ac) => {
            ac == "aac"
                && p.audio_rate.is_none_or(|r| r == plan.target_audio_rate)
                && p.audio_channels.is_none_or(|c| c == plan.target_audio_channels)
        }
        None => false,
    };
    codec_ok && dim_ok && fps_ok && audio_ok
}

fn build_transcode_plan(
    probes: &[MediaProbeInfo],
    ffmpeg: Option<&Path>,
    fallback_reason: &str,
) -> TranscodePlan {
    let mut best_w = 0u32;
    let mut best_h = 0u32;
    let mut best_area = 0u64;
    let mut best_fps: Option<f64> = None;
    let mut has_hevc = false;
    let mut best_audio_rate = 0u32;
    let mut best_audio_ch = 0u32;

    let mut seen_res: Vec<String> = Vec::new();
    let mut seen_codecs: Vec<String> = Vec::new();
    let mut seen_audio_codecs: Vec<String> = Vec::new();
    let mut seen_audio_rates: Vec<String> = Vec::new();
    let mut seen_audio_channels: Vec<String> = Vec::new();

    for p in probes {
        if let (Some(w), Some(h)) = (p.width, p.height) {
            let area = (w as u64).saturating_mul(h as u64);
            if area > best_area {
                best_area = area;
                best_w = w;
                best_h = h;
            }
            let tag = format!("{w}x{h}");
            if !seen_res.contains(&tag) {
                seen_res.push(tag);
            }
        }
        if let Some(fps) = p.fps.filter(|f| f.is_finite() && *f > 0.0) {
            best_fps = Some(best_fps.map_or(fps, |cur| cur.max(fps)));
        }
        if let Some(ref vc) = p.video_codec {
            if vc == "hevc" {
                has_hevc = true;
            }
            let upper = vc.to_ascii_uppercase();
            if !seen_codecs.contains(&upper) {
                seen_codecs.push(upper);
            }
        }
        if let Some(ref ac) = p.audio_codec {
            let upper = ac.to_ascii_uppercase();
            if !seen_audio_codecs.contains(&upper) {
                seen_audio_codecs.push(upper);
            }
        }
        if let Some(ar) = p.audio_rate {
            if ar > best_audio_rate {
                best_audio_rate = ar;
            }
            let tag = format!("{ar}Hz");
            if !seen_audio_rates.contains(&tag) {
                seen_audio_rates.push(tag);
            }
        }
        if let Some(ch) = p.audio_channels {
            if ch > best_audio_ch {
                best_audio_ch = ch;
            }
            let tag = format!("{ch}ch");
            if !seen_audio_channels.contains(&tag) {
                seen_audio_channels.push(tag);
            }
        }
    }

    let target_width = round_even_dim(best_w, 1920);
    let target_height = round_even_dim(best_h, 1080);
    let target_fps = normalize_target_fps(best_fps);
    let can_hevc = has_hevc
        && ffmpeg.is_none_or(|ff| {
            let avail = query_ffmpeg_encoders(ff);
            preferred_video_encoders("hevc")
                .iter()
                .any(|enc| avail.contains(*enc))
        });
    let target_video_codec = if can_hevc {
        "hevc".to_string()
    } else {
        "h264".to_string()
    };
    let target_audio_rate = if best_audio_rate >= 48_000 {
        48_000
    } else if best_audio_rate >= 44_100 {
        44_100
    } else {
        48_000
    };
    let target_audio_channels = if best_audio_ch == 1 { 1 } else { 2 };

    let mut diff_parts: Vec<String> = Vec::new();
    if seen_res.len() > 1 {
        diff_parts.push(seen_res.join(" / "));
    }
    if seen_codecs.len() > 1 {
        diff_parts.push(seen_codecs.join(" / "));
    }
    if seen_audio_codecs.len() > 1 {
        diff_parts.push(seen_audio_codecs.join(" / "));
    }
    if seen_audio_rates.len() > 1 {
        diff_parts.push(seen_audio_rates.join(" / "));
    }
    if seen_audio_channels.len() > 1 {
        diff_parts.push(seen_audio_channels.join(" / "));
    }
    let reason_detail = if !diff_parts.is_empty() {
        diff_parts.join(" · ")
    } else {
        fallback_reason.to_string()
    };

    let mut plan = TranscodePlan {
        target_width,
        target_height,
        target_fps,
        target_video_codec,
        target_audio_rate,
        target_audio_channels,
        mismatched_count: 0,
        total_episodes: probes.len(),
        reason_detail,
    };

    let mismatched = probes.iter().filter(|p| !probe_matches_plan(p, &plan)).count();
    plan.mismatched_count = if mismatched > 0 { mismatched } else { probes.len() };
    plan
}

fn transcode_episode_with_encoder(
    ffmpeg: &Path,
    input: &Path,
    output_mp4: &Path,
    plan: &TranscodePlan,
    has_audio_in_source: bool,
    encoder: &str,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let w = plan.target_width;
    let h = plan.target_height;
    let fps_str = if (plan.target_fps - plan.target_fps.round()).abs() < 0.01 {
        format!("{}", plan.target_fps.round() as u32)
    } else {
        format!("{:.2}", plan.target_fps)
    };
    let vf = format!(
        "scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps={fps_str},format=yuv420p"
    );

    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-y").arg("-v").arg("error").arg("-i").arg(input);
    if !has_audio_in_source {
        let layout = if plan.target_audio_channels == 1 {
            "mono"
        } else {
            "stereo"
        };
        cmd.arg("-f")
            .arg("lavfi")
            .arg("-i")
            .arg(format!(
                "anullsrc=channel_layout={layout}:sample_rate={}",
                plan.target_audio_rate
            ))
            .arg("-map")
            .arg("0:v:0")
            .arg("-map")
            .arg("1:a:0")
            .arg("-shortest");
    } else {
        cmd.arg("-map").arg("0:v:0").arg("-map").arg("0:a:0");
    }

    cmd.arg("-vf").arg(&vf);
    apply_video_encoder_args(&mut cmd, encoder);

    cmd.arg("-c:a")
        .arg("aac")
        .arg("-ar")
        .arg(plan.target_audio_rate.to_string())
        .arg("-ac")
        .arg(plan.target_audio_channels.to_string())
        .arg("-b:a")
        .arg("192k")
        .arg("-video_track_timescale")
        .arg("90000")
        .arg("-avoid_negative_ts")
        .arg("make_zero")
        .arg("-movflags")
        .arg("+faststart")
        .arg(output_mp4);

    let out = match run_cancellable_ffmpeg(&mut cmd, Some(cancel)) {
        Ok(o) => o,
        Err(e) => {
            let _ = fs::remove_file(output_mp4);
            return Err(e);
        }
    };
    if out.status.success()
        && output_mp4.is_file()
        && fs::metadata(output_mp4).is_ok_and(|m| m.len() > 0)
    {
        return Ok(());
    }
    let _ = fs::remove_file(output_mp4);
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if err.is_empty() {
        format!("ffmpeg transcode failed ({encoder})")
    } else {
        err
    })
}

fn transcode_episode_to_target(
    ffmpeg: &Path,
    input: &Path,
    output_mp4: &Path,
    plan: &TranscodePlan,
    has_audio_in_source: bool,
    encoder_chain: &[&str],
    active_encoder_idx: &mut usize,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let start = (*active_encoder_idx).min(encoder_chain.len().saturating_sub(1));
    let mut last_err = "ffmpeg transcode failed".to_string();
    for (offset, &encoder) in encoder_chain[start..].iter().enumerate() {
        if cancel.load(Ordering::Acquire) {
            let _ = fs::remove_file(output_mp4);
            return Err(i18n_err::key("error.extDownloadCancelled"));
        }
        match transcode_episode_with_encoder(
            ffmpeg,
            input,
            output_mp4,
            plan,
            has_audio_in_source,
            encoder,
            cancel,
        ) {
            Ok(()) => {
                *active_encoder_idx = start + offset;
                return Ok(());
            }
            Err(err) => {
                let _ = fs::remove_file(output_mp4);
                if cancel.load(Ordering::Acquire) {
                    return Err(i18n_err::key("error.extDownloadCancelled"));
                }
                last_err = err;
                *active_encoder_idx = (start + offset + 1).min(encoder_chain.len().saturating_sub(1));
            }
        }
    }
    Err(last_err)
}

pub(super) fn transcode_and_merge_to_highest<F>(
    ffmpeg: &Path,
    episode_files: &[PathBuf],
    output_mp4: &Path,
    work_dir: &Path,
    plan: &TranscodePlan,
    cancel: &AtomicBool,
    mut on_episode_progress: F,
) -> Result<(), String>
where
    F: FnMut(usize, usize),
{
    if episode_files.is_empty() {
        return Err(i18n_err::key("error.extDownloadNoSegments"));
    }
    fs::create_dir_all(work_dir)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();

    let available_encoders = query_ffmpeg_encoders(ffmpeg);
    let encoder_chain = select_video_encoder_chain(&plan.target_video_codec, &available_encoders);
    let mut active_encoder_idx: usize = 0;

    let probes: Vec<MediaProbeInfo> = episode_files
        .iter()
        .map(|p| probe_media_info(p, Some(ffmpeg)))
        .collect();
    let expected_duration_secs = if probes.iter().all(|p| p.duration_secs.is_some_and(|d| d > 0.0)) {
        Some(probes.iter().filter_map(|p| p.duration_secs).sum::<f64>())
    } else {
        None
    };

    let mut temp_files: Vec<PathBuf> = Vec::new();
    let mut ready_files: Vec<PathBuf> = Vec::with_capacity(episode_files.len());
    let mut copied_indices: Vec<usize> = Vec::new();
    let total = episode_files.len();

    let cleanup = |temps: &[PathBuf]| {
        for p in temps {
            let _ = fs::remove_file(p);
        }
    };

    for (idx, (ep, probe)) in episode_files.iter().zip(probes.iter()).enumerate() {
        if cancel.load(Ordering::Acquire) {
            cleanup(&temp_files);
            return Err(i18n_err::key("error.extDownloadCancelled"));
        }
        on_episode_progress(idx, total);

        if probe_matches_plan(probe, plan) {
            ready_files.push(ep.clone());
            copied_indices.push(idx);
        } else {
            let tmp = work_dir.join(format!(".hgdl-xc-{pid}-{stamp}-{idx}.mp4"));
            if let Err(err) = transcode_episode_to_target(
                ffmpeg,
                ep,
                &tmp,
                plan,
                probe.audio_codec.is_some(),
                &encoder_chain,
                &mut active_encoder_idx,
                cancel,
            ) {
                cleanup(&temp_files);
                return Err(err);
            }
            temp_files.push(tmp.clone());
            ready_files.push(tmp);
        }
    }

    if cancel.load(Ordering::Acquire) {
        cleanup(&temp_files);
        return Err(i18n_err::key("error.extDownloadCancelled"));
    }
    on_episode_progress(total, total);

    let hevc_tag = plan.target_video_codec == "hevc";
    // First attempt lossless merge via Annex-B TS (preserves untouched highest-quality episodes).
    let merge_try = merge_via_normalized_ts_and_remux(
        ffmpeg,
        &ready_files,
        output_mp4,
        work_dir,
        &plan.target_video_codec,
        expected_duration_secs,
        Some(cancel),
    )
    .or_else(|first_err| {
        let _ = fs::remove_file(output_mp4);
        if cancel.load(Ordering::Acquire) {
            return Err(first_err);
        }
        merge_via_normalized_mp4_concat(
            ffmpeg,
            &ready_files,
            output_mp4,
            work_dir,
            hevc_tag,
            expected_duration_secs,
            Some(cancel),
        )
    });

    if merge_try.is_ok() {
        cleanup(&temp_files);
        return Ok(());
    }
    if cancel.load(Ordering::Acquire) {
        let _ = fs::remove_file(output_mp4);
        cleanup(&temp_files);
        return Err(i18n_err::key("error.extDownloadCancelled"));
    }

    // If copied high-quality episodes still had incompatible parameter sets with transcoded episodes,
    // normalize those remaining episodes to the exact same encoder profile and concat cleanly.
    if !copied_indices.is_empty() {
        for idx in copied_indices {
            if cancel.load(Ordering::Acquire) {
                let _ = fs::remove_file(output_mp4);
                cleanup(&temp_files);
                return Err(i18n_err::key("error.extDownloadCancelled"));
            }
            let tmp = work_dir.join(format!(".hgdl-xc-all-{pid}-{stamp}-{idx}.mp4"));
            if let Err(err) = transcode_episode_to_target(
                ffmpeg,
                &episode_files[idx],
                &tmp,
                plan,
                probes[idx].audio_codec.is_some(),
                &encoder_chain,
                &mut active_encoder_idx,
                cancel,
            ) {
                cleanup(&temp_files);
                return Err(err);
            }
            temp_files.push(tmp.clone());
            ready_files[idx] = tmp;
        }
        let _ = fs::remove_file(output_mp4);
        let final_res = run_ffmpeg_concat(
            ffmpeg,
            &ready_files,
            output_mp4,
            work_dir,
            false,
            hevc_tag,
            expected_duration_secs,
            Some(cancel),
        )
        .or_else(|first_err| {
            let _ = fs::remove_file(output_mp4);
            if cancel.load(Ordering::Acquire) {
                return Err(first_err);
            }
            merge_via_normalized_ts_and_remux(
                ffmpeg,
                &ready_files,
                output_mp4,
                work_dir,
                &plan.target_video_codec,
                expected_duration_secs,
                Some(cancel),
            )
        });
        cleanup(&temp_files);
        return final_res;
    }

    cleanup(&temp_files);
    merge_try
}

pub(super) fn export_file(src: &Path, dst: &Path, keep_src: bool) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    }
    if keep_src {
        fs::copy(src, dst)
            .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
        return Ok(());
    }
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

// ============================================================================
// Pure Rust MPEG-TS Lossless Merger (PCR/PTS/DTS 33-bit rebase + PID CC)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
struct TsStreamSignature {
    pmt_pid: u16,
    pcr_pid: u16,
    streams: Vec<(u8, u16)>, // (stream_type, elementary_pid) sorted by pid
}

struct TsFileSpan {
    sig: Option<TsStreamSignature>,
    min_ts: i128,
    max_ts: i128,
    estimated_step: u64,
    non_null_bytes: u64,
    total_file_bytes: u64,
    valid_packets: u64,
}

struct TsPacketReader {
    file: File,
    buf: Vec<u8>,
    pos: usize,
    len: usize,
    eof: bool,
    synced: bool,
    valid_packets: u64,
    skipped_bytes: u64,
}

impl TsPacketReader {
    fn open(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| e.to_string())?;
        Ok(Self {
            file,
            buf: vec![0u8; TS_PACKET_SIZE * 1024],
            pos: 0,
            len: 0,
            eof: false,
            synced: false,
            valid_packets: 0,
            skipped_bytes: 0,
        })
    }

    fn ensure_bytes(&mut self, min_need: usize) -> Result<(), String> {
        if self.len - self.pos >= min_need || self.eof {
            return Ok(());
        }
        if self.pos > 0 {
            let rem = self.len - self.pos;
            if rem > 0 {
                self.buf.copy_within(self.pos..self.len, 0);
            }
            self.len = rem;
            self.pos = 0;
        }
        while self.len < self.buf.len() {
            let n = self
                .file
                .read(&mut self.buf[self.len..])
                .map_err(|e| e.to_string())?;
            if n == 0 {
                self.eof = true;
                break;
            }
            self.len += n;
            if self.len - self.pos >= min_need {
                break;
            }
        }
        Ok(())
    }

    fn find_sync_in_window(&self, start: usize, end_limit: usize) -> Option<usize> {
        let avail = self.len;
        let max_start = end_limit.min(avail);
        if start >= max_start {
            return None;
        }
        if avail >= start + TS_PACKET_SIZE * 3 {
            let limit = max_start.min(avail - TS_PACKET_SIZE * 2);
            for off in start..limit {
                if self.buf[off] == 0x47
                    && self.buf[off + TS_PACKET_SIZE] == 0x47
                    && self.buf[off + TS_PACKET_SIZE * 2] == 0x47
                {
                    return Some(off);
                }
            }
            if !self.eof {
                return None;
            }
        }
        if self.eof {
            if avail >= start + TS_PACKET_SIZE * 2 {
                let limit = max_start.min(avail - TS_PACKET_SIZE);
                for off in start..limit {
                    if self.buf[off] == 0x47 && self.buf[off + TS_PACKET_SIZE] == 0x47 {
                        return Some(off);
                    }
                }
            }
            if avail >= start + TS_PACKET_SIZE {
                let limit = max_start.min(avail - TS_PACKET_SIZE + 1);
                for off in start..limit {
                    if self.buf[off] == 0x47 && avail - off == TS_PACKET_SIZE {
                        return Some(off);
                    }
                }
            }
        }
        None
    }

    fn next_packet(&mut self) -> Result<Option<[u8; TS_PACKET_SIZE]>, String> {
        loop {
            self.ensure_bytes(TS_PACKET_SIZE * 4)?;
            let avail = self.len - self.pos;
            if avail < TS_PACKET_SIZE {
                self.skipped_bytes = self.skipped_bytes.saturating_add(avail as u64);
                self.pos = self.len;
                return Ok(None);
            }

            if self.synced {
                if self.buf[self.pos] == 0x47 {
                    // Check whether the next packet boundary loses sync (e.g. inter-segment ID3 or truncated tail).
                    let boundary_ok = avail < TS_PACKET_SIZE * 2
                        || self.buf[self.pos + TS_PACKET_SIZE] == 0x47;
                    if !boundary_ok {
                        // If a fresh 3-packet sync begins inside this 188-byte window, current bytes are a truncated tail.
                        if let Some(resync_off) = self.find_sync_in_window(
                            self.pos + 1,
                            (self.pos + TS_PACKET_SIZE).min(self.len),
                        ) {
                            self.skipped_bytes = self
                                .skipped_bytes
                                .saturating_add((resync_off - self.pos) as u64);
                            self.pos = resync_off;
                            continue;
                        }
                        // Otherwise this is a valid final packet before an inter-segment metadata block (e.g. ID3).
                        self.synced = false;
                    }
                    let mut pkt = [0u8; TS_PACKET_SIZE];
                    pkt.copy_from_slice(&self.buf[self.pos..self.pos + TS_PACKET_SIZE]);
                    self.pos += TS_PACKET_SIZE;
                    self.valid_packets = self.valid_packets.saturating_add(1);
                    return Ok(Some(pkt));
                }
                self.synced = false;
            }

            if let Some(sync_off) = self.find_sync_in_window(self.pos, self.len) {
                self.skipped_bytes = self
                    .skipped_bytes
                    .saturating_add((sync_off - self.pos) as u64);
                self.pos = sync_off;
                self.synced = true;
                continue;
            }

            if self.eof {
                self.skipped_bytes = self.skipped_bytes.saturating_add(avail as u64);
                self.pos = self.len;
                return Ok(None);
            }

            // Advance past un-synced bytes while keeping enough tail overlap for a 3-packet sync.
            let keep = TS_PACKET_SIZE * 3;
            if avail > keep {
                let drop_n = avail - keep;
                self.skipped_bytes = self.skipped_bytes.saturating_add(drop_n as u64);
                self.pos += drop_n;
            } else {
                self.skipped_bytes = self.skipped_bytes.saturating_add(1);
                self.pos += 1;
            }
        }
    }
}

fn decode_pts_dts(b: &[u8]) -> Option<u64> {
    if b.len() < 5 {
        return None;
    }
    let marker_ok = (b[0] & 0x01) != 0 && (b[2] & 0x01) != 0 && (b[4] & 0x01) != 0;
    if !marker_ok {
        return None;
    }
    let p32_30 = ((b[0] >> 1) & 0x07) as u64;
    let p29_15 = (((b[1] as u64) << 7) | ((b[2] as u64) >> 1)) & 0x7FFF;
    let p14_0 = (((b[3] as u64) << 7) | ((b[4] as u64) >> 1)) & 0x7FFF;
    Some((p32_30 << 30) | (p29_15 << 15) | p14_0)
}

fn encode_pts_dts(b: &mut [u8], val: u64) {
    let v = val & MPEG_CLOCK_MASK;
    let prefix = b[0] & 0xF0;
    b[0] = prefix | ((((v >> 30) & 0x07) as u8) << 1) | 0x01;
    b[1] = ((v >> 22) & 0xFF) as u8;
    b[2] = ((((v >> 15) & 0x7F) as u8) << 1) | 0x01;
    b[3] = ((v >> 7) & 0xFF) as u8;
    b[4] = (((v & 0x7F) as u8) << 1) | 0x01;
}

fn decode_pcr_base(b: &[u8]) -> u64 {
    ((b[0] as u64) << 25)
        | ((b[1] as u64) << 17)
        | ((b[2] as u64) << 9)
        | ((b[3] as u64) << 1)
        | (((b[4] as u64) >> 7) & 0x01)
}

fn encode_pcr_base(b: &mut [u8], base: u64) {
    let v = base & MPEG_CLOCK_MASK;
    b[0] = ((v >> 25) & 0xFF) as u8;
    b[1] = ((v >> 17) & 0xFF) as u8;
    b[2] = ((v >> 9) & 0xFF) as u8;
    b[3] = ((v >> 1) & 0xFF) as u8;
    b[4] = (((v & 0x01) as u8) << 7) | (b[4] & 0x7F);
}

fn parse_pat_pmt_pid(pkt: &[u8]) -> Option<u16> {
    let pusi = (pkt[1] & 0x40) != 0;
    let afc = (pkt[3] >> 4) & 0x03;
    if !pusi || (afc & 1) == 0 {
        return None;
    }
    let mut off = 4usize;
    if (afc & 2) != 0 {
        off = off.checked_add(1 + *pkt.get(4)? as usize)?;
    }
    let pointer = *pkt.get(off)? as usize;
    off = off.checked_add(1 + pointer)?;
    if off + 12 > TS_PACKET_SIZE || pkt[off] != 0x00 {
        return None;
    }
    let sec_len = (((pkt[off + 1] & 0x0F) as usize) << 8) | (pkt[off + 2] as usize);
    let sec_end = (off + 3 + sec_len).saturating_sub(4).min(TS_PACKET_SIZE);
    let mut cur = off + 8;
    while cur + 4 <= sec_end {
        let prog_num = ((pkt[cur] as u16) << 8) | (pkt[cur + 1] as u16);
        let pid = (((pkt[cur + 2] & 0x1F) as u16) << 8) | (pkt[cur + 3] as u16);
        if prog_num != 0 {
            return Some(pid);
        }
        cur += 4;
    }
    None
}

fn parse_pmt_signature(pkt: &[u8], pmt_pid: u16) -> Option<TsStreamSignature> {
    let pusi = (pkt[1] & 0x40) != 0;
    let afc = (pkt[3] >> 4) & 0x03;
    if !pusi || (afc & 1) == 0 {
        return None;
    }
    let mut off = 4usize;
    if (afc & 2) != 0 {
        off = off.checked_add(1 + *pkt.get(4)? as usize)?;
    }
    let pointer = *pkt.get(off)? as usize;
    off = off.checked_add(1 + pointer)?;
    if off + 12 > TS_PACKET_SIZE || pkt[off] != 0x02 {
        return None;
    }
    let sec_len = (((pkt[off + 1] & 0x0F) as usize) << 8) | (pkt[off + 2] as usize);
    let sec_end = (off + 3 + sec_len).saturating_sub(4).min(TS_PACKET_SIZE);
    let pcr_pid = (((pkt[off + 8] & 0x1F) as u16) << 8) | (pkt[off + 9] as u16);
    let prog_info_len = (((pkt[off + 10] & 0x0F) as usize) << 8) | (pkt[off + 11] as usize);
    let mut cur = off + 12 + prog_info_len;
    let mut streams = Vec::new();
    while cur + 5 <= sec_end {
        let stype = pkt[cur];
        let epid = (((pkt[cur + 1] & 0x1F) as u16) << 8) | (pkt[cur + 2] as u16);
        let es_info_len = (((pkt[cur + 3] & 0x0F) as usize) << 8) | (pkt[cur + 4] as usize);
        streams.push((stype, epid));
        cur = cur + 5 + es_info_len;
    }
    streams.sort_by_key(|&(_, pid)| pid);
    Some(TsStreamSignature {
        pmt_pid,
        pcr_pid,
        streams,
    })
}

fn signed_33bit_diff(cur: u64, anchor: u64) -> i64 {
    let diff = cur.wrapping_sub(anchor) & MPEG_CLOCK_MASK;
    if diff >= (MPEG_CLOCK_MOD / 2) {
        (diff as i64) - (MPEG_CLOCK_MOD as i64)
    } else {
        diff as i64
    }
}

fn scan_ts_file_span(path: &Path) -> Result<TsFileSpan, String> {
    let total_file_bytes = fs::metadata(path).map_err(|e| e.to_string())?.len();
    let mut reader = TsPacketReader::open(path)?;

    let mut pmt_pid: Option<u16> = None;
    let mut sig: Option<TsStreamSignature> = None;
    let mut pes_anchor: Option<u64> = None;
    let mut pes_min_rel: Option<i64> = None;
    let mut pes_max_rel: Option<i64> = None;
    let mut pcr_anchor: Option<u64> = None;
    let mut pcr_min_rel: Option<i64> = None;
    let mut pcr_max_rel: Option<i64> = None;
    let mut prev_by_pid: HashMap<u16, i64> = HashMap::new();
    let mut best_step: Option<u64> = None;
    let mut non_null_packets: u64 = 0;

    while let Some(pkt) = reader.next_packet()? {
        let pid = (((pkt[1] & 0x1F) as u16) << 8) | (pkt[2] as u16);
        if pid != 0x1FFF {
            non_null_packets = non_null_packets.saturating_add(1);
        }
        if pid == 0x0000 && pmt_pid.is_none() {
            pmt_pid = parse_pat_pmt_pid(&pkt);
        } else if Some(pid) == pmt_pid && sig.is_none() {
            sig = parse_pmt_signature(&pkt, pid);
        }

        let pusi = (pkt[1] & 0x40) != 0;
        let afc = (pkt[3] >> 4) & 0x03;
        let mut payload_off = 4usize;
        if (afc & 2) != 0 {
            let af_len = pkt[4] as usize;
            if af_len >= 7 && (pkt[5] & 0x10) != 0 && 12 <= TS_PACKET_SIZE {
                let pcr = decode_pcr_base(&pkt[6..11]);
                let base_anchor = *pcr_anchor.get_or_insert(pcr);
                let rel = signed_33bit_diff(pcr, base_anchor);
                pcr_min_rel = Some(pcr_min_rel.map_or(rel, |m| m.min(rel)));
                pcr_max_rel = Some(pcr_max_rel.map_or(rel, |m| m.max(rel)));
            }
            payload_off = 5usize.saturating_add(af_len);
        }
        if pusi && (afc & 1) != 0 && payload_off + 14 <= TS_PACKET_SIZE {
            let pes = &pkt[payload_off..];
            if pes[0] == 0x00 && pes[1] == 0x00 && pes[2] == 0x01 {
                let sid = pes[3];
                if (0xC0..=0xEF).contains(&sid) {
                    let flags = (pes[7] >> 6) & 0x03;
                    if flags == 2 || flags == 3 {
                        if let Some(pts_raw) = decode_pts_dts(&pes[9..14]) {
                            let base_anchor = *pes_anchor.get_or_insert(pts_raw);
                            let rel = signed_33bit_diff(pts_raw, base_anchor);
                            pes_min_rel = Some(pes_min_rel.map_or(rel, |m| m.min(rel)));
                            pes_max_rel = Some(pes_max_rel.map_or(rel, |m| m.max(rel)));
                            if let Some(prev) = prev_by_pid.insert(pid, rel) {
                                if rel > prev {
                                    let diff = (rel - prev) as u64;
                                    if (90..=18_000).contains(&diff) {
                                        best_step = Some(best_step.map_or(diff, |s| s.min(diff)));
                                    }
                                }
                            }
                        }
                    }
                    if flags == 3 && payload_off + 19 <= TS_PACKET_SIZE {
                        if let Some(dts_raw) = decode_pts_dts(&pes[14..19]) {
                            let base_anchor = *pes_anchor.get_or_insert(dts_raw);
                            let rel = signed_33bit_diff(dts_raw, base_anchor);
                            pes_min_rel = Some(pes_min_rel.map_or(rel, |m| m.min(rel)));
                            pes_max_rel = Some(pes_max_rel.map_or(rel, |m| m.max(rel)));
                        }
                    }
                }
            }
        }
    }

    if reader.valid_packets == 0 || non_null_packets == 0 {
        return Err("not a valid MPEG-TS stream".to_string());
    }
    let valid_bytes = reader.valid_packets.saturating_mul(TS_PACKET_SIZE as u64);
    if total_file_bytes > 64 * 1024 && valid_bytes < total_file_bytes.saturating_mul(65) / 100 {
        return Err("MPEG-TS stream has too many un-synced bytes".to_string());
    }

    let (min_ts, max_ts) = if let (Some(a), Some(min_r), Some(max_r)) = (pes_anchor, pes_min_rel, pes_max_rel) {
        (a as i128 + min_r as i128, a as i128 + max_r as i128)
    } else if let (Some(a), Some(min_r), Some(max_r)) = (pcr_anchor, pcr_min_rel, pcr_max_rel) {
        (a as i128 + min_r as i128, a as i128 + max_r as i128)
    } else {
        (0, 0)
    };

    Ok(TsFileSpan {
        sig,
        min_ts,
        max_ts,
        estimated_step: best_step.unwrap_or(3600),
        non_null_bytes: non_null_packets.saturating_mul(TS_PACKET_SIZE as u64),
        total_file_bytes,
        valid_packets: reader.valid_packets,
    })
}

fn merge_mpeg_ts_files(inputs: &[PathBuf], output_ts: &Path) -> Result<u64, String> {
    let mut spans = Vec::with_capacity(inputs.len());
    for p in inputs {
        spans.push(scan_ts_file_span(p)?);
    }
    if let Some(ref base_sig) = spans[0].sig {
        for s in &spans[1..] {
            if let Some(ref cur_sig) = s.sig {
                if cur_sig != base_sig {
                    return Err("TS stream parameters differ between episodes".to_string());
                }
            }
        }
    }

    let out_file = File::create(output_ts)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    let mut writer = BufWriter::with_capacity(512 * 1024, out_file);
    let mut cc_table = vec![0u8; 8192];
    let mut cc_seen = vec![false; 8192];
    let mut timeline_end: i128 = 0;
    let mut total_expected_non_null: u64 = 0;

    for (ep_idx, (path, span)) in inputs.iter().zip(spans.iter()).enumerate() {
        let ep_shift_signed: i128 = if ep_idx == 0 {
            0
        } else {
            timeline_end - span.min_ts
        };
        let ep_duration: i128 = (span.max_ts - span.min_ts).max(0) + (span.estimated_step as i128);
        if ep_idx == 0 {
            timeline_end = span.max_ts + (span.estimated_step as i128);
        } else {
            timeline_end += ep_duration;
        }
        total_expected_non_null = total_expected_non_null.saturating_add(span.non_null_bytes);

        let mut reader = TsPacketReader::open(path)?;
        let mut ep_written_packets: u64 = 0;

        while let Some(mut pkt) = reader.next_packet()? {
            let pid = (((pkt[1] & 0x1F) as u16) << 8) | (pkt[2] as u16);
            if pid == 0x1FFF {
                continue;
            }

            let pid_usize = pid as usize;
            let afc = (pkt[3] >> 4) & 0x03;
            let next_cc = if (afc & 1) != 0 {
                if !cc_seen[pid_usize] {
                    cc_seen[pid_usize] = true;
                    cc_table[pid_usize] = pkt[3] & 0x0F;
                } else {
                    cc_table[pid_usize] = (cc_table[pid_usize] + 1) & 0x0F;
                }
                cc_table[pid_usize]
            } else {
                cc_table[pid_usize]
            };
            pkt[3] = (pkt[3] & 0xF0) | next_cc;

            let mut payload_off = 4usize;
            if (afc & 2) != 0 {
                let af_len = pkt[4] as usize;
                if ep_idx > 0 && af_len >= 7 && (pkt[5] & 0x10) != 0 && 12 <= TS_PACKET_SIZE {
                    let pcr = decode_pcr_base(&pkt[6..11]);
                    let shifted = ((pcr as i128 + ep_shift_signed).rem_euclid(MPEG_CLOCK_MOD as i128)) as u64;
                    encode_pcr_base(&mut pkt[6..11], shifted);
                }
                payload_off = 5usize.saturating_add(af_len);
            }

            let pusi = (pkt[1] & 0x40) != 0;
            if ep_idx > 0 && pusi && (afc & 1) != 0 && payload_off + 14 <= TS_PACKET_SIZE {
                let pes = &mut pkt[payload_off..];
                if pes[0] == 0x00 && pes[1] == 0x00 && pes[2] == 0x01 && (0xC0..=0xEF).contains(&pes[3]) {
                    let flags = (pes[7] >> 6) & 0x03;
                    if flags == 2 || flags == 3 {
                        if let Some(pts_raw) = decode_pts_dts(&pes[9..14]) {
                            let shifted = ((pts_raw as i128 + ep_shift_signed).rem_euclid(MPEG_CLOCK_MOD as i128)) as u64;
                            encode_pts_dts(&mut pes[9..14], shifted);
                        }
                    }
                    if flags == 3 && payload_off + 19 <= TS_PACKET_SIZE {
                        if let Some(dts_raw) = decode_pts_dts(&pes[14..19]) {
                            let shifted = ((dts_raw as i128 + ep_shift_signed).rem_euclid(MPEG_CLOCK_MOD as i128)) as u64;
                            encode_pts_dts(&mut pes[14..19], shifted);
                        }
                    }
                }
            }

            writer
                .write_all(&pkt)
                .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
            ep_written_packets = ep_written_packets.saturating_add(1);
        }

        let written_bytes = ep_written_packets.saturating_mul(TS_PACKET_SIZE as u64);
        if ep_written_packets == 0 || (span.valid_packets > 0 && written_bytes < span.non_null_bytes.saturating_mul(95) / 100) {
            return Err(format!(
                "TS merge dropped packets in episode {} ({} written vs {} expected bytes)",
                ep_idx + 1,
                written_bytes,
                span.non_null_bytes.max(span.total_file_bytes)
            ));
        }
    }

    writer
        .flush()
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    Ok(total_expected_non_null)
}

// ============================================================================
// Pure Rust fMP4 Lossless Merger
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
struct Mp4TrackSignature {
    track_id: u32,
    handler_type: [u8; 4],
    timescale: u32,
    stsd_payload: Vec<u8>,
}

struct Mp4TopBox {
    offset: u64,
    size: u64,
    hdr: usize,
    kind: [u8; 4],
}

fn box_header_len(buf: &[u8]) -> usize {
    if buf.len() >= 16 && u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) == 1 {
        16
    } else {
        8
    }
}

fn collect_top_level_boxes_strict(path: &Path) -> Result<(u64, Vec<Mp4TopBox>), String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    if len < 8 {
        return Err("MP4 file too small".to_string());
    }
    let mut out = Vec::new();
    let mut off = 0u64;
    while off < len {
        let Some((sz, hdr, kind)) = read_box_at(&mut f, off, len)? else {
            return Err(format!("truncated or malformed MP4 box at offset {off}/{len}"));
        };
        out.push(Mp4TopBox {
            offset: off,
            size: sz,
            hdr,
            kind,
        });
        off += sz;
    }
    if off != len {
        return Err("MP4 top-level box traversal did not reach EOF".to_string());
    }
    Ok((len, out))
}

fn iter_mem_boxes(buf: &[u8]) -> Vec<(usize, usize, usize, [u8; 4])> {
    let mut out = Vec::new();
    let mut off = 0usize;
    while off + 8 <= buf.len() {
        let sz32 = u32::from_be_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]) as usize;
        let kind = [buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]];
        let (sz, hdr) = if sz32 == 1 {
            if off + 16 > buf.len() {
                break;
            }
            let sz64 = u64::from_be_bytes([
                buf[off + 8],
                buf[off + 9],
                buf[off + 10],
                buf[off + 11],
                buf[off + 12],
                buf[off + 13],
                buf[off + 14],
                buf[off + 15],
            ]);
            (usize::try_from(sz64).unwrap_or(usize::MAX), 16)
        } else if sz32 == 0 {
            (buf.len() - off, 8)
        } else {
            (sz32, 8)
        };
        if sz < hdr || off.saturating_add(sz) > buf.len() {
            break;
        }
        out.push((off, hdr, sz, kind));
        off += sz;
    }
    out
}

fn extract_moov_track_sigs_and_defaults(moov: &[u8]) -> (Vec<Mp4TrackSignature>, HashMap<u32, u32>) {
    let mut sigs = Vec::new();
    let mut default_durs = HashMap::new();
    let moov_hdr = box_header_len(moov);
    if moov.len() <= moov_hdr {
        return (sigs, default_durs);
    }
    let moov_body = &moov[moov_hdr..];
    for (off, hdr, sz, kind) in iter_mem_boxes(moov_body) {
        let box_bytes = &moov_body[off..off + sz];
        if &kind == b"mvex" {
            for (mo, mh, ms, mk) in iter_mem_boxes(&box_bytes[hdr..]) {
                if &mk == b"trex" && ms >= mh + 24 {
                    let p = &box_bytes[hdr + mo + mh..];
                    let track_id = u32::from_be_bytes([p[4], p[5], p[6], p[7]]);
                    let def_dur = u32::from_be_bytes([p[12], p[13], p[14], p[15]]);
                    default_durs.insert(track_id, def_dur);
                }
            }
        } else if &kind == b"trak" {
            let mut track_id = 0u32;
            let mut handler = [0u8; 4];
            let mut timescale = 0u32;
            let mut stsd = Vec::new();
            for (to, th, ts, tk) in iter_mem_boxes(&box_bytes[hdr..]) {
                let tb = &box_bytes[hdr + to..hdr + to + ts];
                if &tk == b"tkhd" && tb.len() >= th + 24 {
                    let ver = tb[th];
                    let tid_off = if ver == 1 { th + 20 } else { th + 12 };
                    if tid_off + 4 <= tb.len() {
                        track_id = u32::from_be_bytes([
                            tb[tid_off],
                            tb[tid_off + 1],
                            tb[tid_off + 2],
                            tb[tid_off + 3],
                        ]);
                    }
                } else if &tk == b"mdia" {
                    for (mo, mh, ms, mk) in iter_mem_boxes(&tb[th..]) {
                        let mb = &tb[th + mo..th + mo + ms];
                        if &mk == b"mdhd" && mb.len() >= mh + 20 {
                            let ver = mb[mh];
                            let ts_off = if ver == 1 { mh + 20 } else { mh + 12 };
                            if ts_off + 4 <= mb.len() {
                                timescale = u32::from_be_bytes([
                                    mb[ts_off],
                                    mb[ts_off + 1],
                                    mb[ts_off + 2],
                                    mb[ts_off + 3],
                                ]);
                            }
                        } else if &mk == b"hdlr" && mb.len() >= mh + 12 {
                            handler.copy_from_slice(&mb[mh + 8..mh + 12]);
                        } else if &mk == b"minf" {
                            for (no, nh, ns, nk) in iter_mem_boxes(&mb[mh..]) {
                                if &nk == b"stbl" {
                                    let sb = &mb[mh + no..mh + no + ns];
                                    for (so, sh, ss, sk) in iter_mem_boxes(&sb[nh..]) {
                                        if &sk == b"stsd" {
                                            stsd = sb[nh + so + sh..nh + so + ss].to_vec();
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if track_id > 0 {
                sigs.push(Mp4TrackSignature {
                    track_id,
                    handler_type: handler,
                    timescale,
                    stsd_payload: stsd,
                });
            }
        }
    }
    (sigs, default_durs)
}

fn rewrite_moov_durations_zero(moov: &mut [u8]) {
    let moov_hdr = box_header_len(moov);
    if moov.len() < moov_hdr + 8 {
        return;
    }
    let boxes = iter_mem_boxes(&moov[moov_hdr..]);
    for (off, hdr, sz, kind) in boxes {
        let box_start = moov_hdr + off;
        let body_start = box_start + hdr;
        let box_end = box_start + sz;
        if &kind == b"mvhd" && body_start + 20 <= box_end {
            let ver = moov[body_start];
            if ver == 0 && body_start + 20 <= box_end {
                moov[body_start + 16..body_start + 20].fill(0);
            } else if ver == 1 && body_start + 32 <= box_end {
                moov[body_start + 24..body_start + 32].fill(0);
            }
        } else if &kind == b"mvex" {
            let sub = iter_mem_boxes(&moov[body_start..box_end]);
            for (so, sh, ss, sk) in sub {
                if &sk == b"mehd" {
                    let p = body_start + so + sh;
                    if p + 8 <= box_end {
                        let ver = moov[p];
                        if ver == 0 && p + 8 <= body_start + so + ss {
                            moov[p + 4..p + 8].fill(0);
                        } else if ver == 1 && p + 12 <= body_start + so + ss {
                            moov[p + 4..p + 12].fill(0);
                        }
                    }
                }
            }
        } else if &kind == b"trak" {
            let trak_sub = iter_mem_boxes(&moov[body_start..box_end]);
            for (to, th, tsz, tk) in trak_sub {
                let tb_body = body_start + to + th;
                let tb_end = body_start + to + tsz;
                if &tk == b"tkhd" && tb_body + 24 <= tb_end {
                    let ver = moov[tb_body];
                    if ver == 0 && tb_body + 24 <= tb_end {
                        moov[tb_body + 20..tb_body + 24].fill(0);
                    } else if ver == 1 && tb_body + 36 <= tb_end {
                        moov[tb_body + 28..tb_body + 36].fill(0);
                    }
                } else if &tk == b"mdia" {
                    let mdia_sub = iter_mem_boxes(&moov[tb_body..tb_end]);
                    for (mo, mh, ms, mk) in mdia_sub {
                        if &mk == b"mdhd" {
                            let mb_body = tb_body + mo + mh;
                            let mb_end = tb_body + mo + ms;
                            if mb_body + 20 <= mb_end {
                                let ver = moov[mb_body];
                                if ver == 0 && mb_body + 20 <= mb_end {
                                    moov[mb_body + 16..mb_body + 20].fill(0);
                                } else if ver == 1 && mb_body + 32 <= mb_end {
                                    moov[mb_body + 24..mb_body + 32].fill(0);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

fn make_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let total = 8u32.saturating_add(payload.len() as u32);
    let mut out = Vec::with_capacity(total as usize);
    out.extend_from_slice(&total.to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    out
}

fn update_fmp4_moof(
    moof_bytes: &[u8],
    seq_number: u32,
    default_durs: &HashMap<u32, u32>,
    track_timescales: &HashMap<u32, u32>,
    track_base_offsets: &HashMap<u32, u64>,
    ep_track_first_tfdt: &mut HashMap<u32, u64>,
    ep_track_max_end: &mut HashMap<u32, u64>,
) -> Result<Vec<u8>, String> {
    let moof_hdr = box_header_len(moof_bytes);
    if moof_bytes.len() < moof_hdr + 8 {
        return Err("invalid moof box".to_string());
    }
    let mut children = Vec::new();
    let mut moof_delta: i32 = 8i32 - (moof_hdr as i32);
    let body = &moof_bytes[moof_hdr..];

    for (off, hdr, sz, kind) in iter_mem_boxes(body) {
        let box_raw = &body[off..off + sz];
        if &kind == b"mfhd" {
            let mut mfhd_payload = box_raw[hdr..].to_vec();
            if mfhd_payload.len() >= 8 {
                mfhd_payload[4..8].copy_from_slice(&seq_number.to_be_bytes());
            }
            let new_mfhd = make_box(b"mfhd", &mfhd_payload);
            moof_delta += (new_mfhd.len() as i32) - (box_raw.len() as i32);
            children.push(new_mfhd);
            continue;
        }
        if &kind != b"traf" {
            children.push(box_raw.to_vec());
            continue;
        }

        let traf_body = &box_raw[hdr..];
        let traf_subs = iter_mem_boxes(traf_body);
        let mut track_id: u32 = 0;
        let mut tfhd_default_dur: Option<u32> = None;
        let mut tfdt_val: Option<u64> = None;
        let mut trun_dur_total: u64 = 0;

        for (to, th, ts, tk) in &traf_subs {
            let tb = &traf_body[*to..*to + *ts];
            let p = &tb[*th..];
            if tk == b"tfhd" && p.len() >= 8 {
                let flags = u32::from_be_bytes([0, p[1], p[2], p[3]]);
                track_id = u32::from_be_bytes([p[4], p[5], p[6], p[7]]);
                if (flags & 0x01) != 0 {
                    // Absolute base-data-offset points to offsets inside the original source file and breaks when merged.
                    return Err("fMP4 fragment uses absolute base_data_offset".to_string());
                }
                let mut cur = 8usize;
                if (flags & 0x02) != 0 {
                    cur += 4;
                }
                if (flags & 0x08) != 0 && cur + 4 <= p.len() {
                    tfhd_default_dur = Some(u32::from_be_bytes([p[cur], p[cur + 1], p[cur + 2], p[cur + 3]]));
                }
            } else if tk == b"tfdt" && p.len() >= 8 {
                let ver = p[0];
                if ver == 1 && p.len() >= 12 {
                    tfdt_val = Some(u64::from_be_bytes([
                        p[4], p[5], p[6], p[7], p[8], p[9], p[10], p[11],
                    ]));
                } else {
                    tfdt_val = Some(u32::from_be_bytes([p[4], p[5], p[6], p[7]]) as u64);
                }
            } else if tk == b"trun" && p.len() >= 8 {
                let flags = u32::from_be_bytes([0, p[1], p[2], p[3]]);
                let count = u32::from_be_bytes([p[4], p[5], p[6], p[7]]);
                let mut cur = 8usize;
                if (flags & 0x0001) != 0 {
                    cur += 4;
                }
                if (flags & 0x0004) != 0 {
                    cur += 4;
                }
                if (flags & 0x0100) != 0 {
                    for _ in 0..count {
                        if cur + 4 > p.len() {
                            break;
                        }
                        let sd = u32::from_be_bytes([p[cur], p[cur + 1], p[cur + 2], p[cur + 3]]);
                        trun_dur_total = trun_dur_total.saturating_add(sd as u64);
                        cur += 4;
                        if (flags & 0x0200) != 0 {
                            cur += 4;
                        }
                        if (flags & 0x0400) != 0 {
                            cur += 4;
                        }
                        if (flags & 0x0800) != 0 {
                            cur += 4;
                        }
                    }
                } else {
                    let per_sample = tfhd_default_dur
                        .or_else(|| default_durs.get(&track_id).copied())
                        .unwrap_or(0) as u64;
                    trun_dur_total = trun_dur_total.saturating_add(per_sample.saturating_mul(count as u64));
                }
            }
        }

        let ep_shift = track_base_offsets.get(&track_id).copied().unwrap_or(0);
        let prev_end = ep_track_max_end.get(&track_id).copied().unwrap_or(ep_shift);
        let timescale = track_timescales.get(&track_id).copied().unwrap_or(90_000).max(1) as u64;
        let max_gap_ticks = timescale.saturating_mul(2);
        let new_tfdt = if let Some(raw_tfdt) = tfdt_val {
            let ep_anchor = *ep_track_first_tfdt.entry(track_id).or_insert(raw_tfdt);
            let candidate = ep_shift.saturating_add(raw_tfdt.saturating_sub(ep_anchor));
            // Guard against intra-episode HLS discontinuities / timestamp resets that would explode duration to hours.
            if candidate < prev_end || candidate.saturating_sub(prev_end) > max_gap_ticks {
                prev_end
            } else {
                candidate
            }
        } else {
            prev_end
        };
        let seg_end = new_tfdt.saturating_add(trun_dur_total);
        ep_track_max_end.insert(track_id, seg_end.max(prev_end));

        let mut traf_children = Vec::new();
        let mut local_delta: i32 = 8i32 - (hdr as i32);
        let mut has_tfdt = false;
        for (to, th, ts, tk) in &traf_subs {
            let tb = &traf_body[*to..*to + *ts];
            if tk == b"tfdt" {
                has_tfdt = true;
                let p = &tb[*th..];
                if p.is_empty() {
                    return Err("invalid tfdt".to_string());
                }
                let old_len = tb.len() as i32;
                let new_tfdt_box = if new_tfdt > u32::MAX as u64 || p[0] == 1 {
                    let mut payload = vec![1, 0, 0, 0];
                    payload.extend_from_slice(&new_tfdt.to_be_bytes());
                    make_box(b"tfdt", &payload)
                } else {
                    let mut payload = vec![0, 0, 0, 0];
                    payload.extend_from_slice(&(new_tfdt as u32).to_be_bytes());
                    make_box(b"tfdt", &payload)
                };
                local_delta += (new_tfdt_box.len() as i32) - old_len;
                traf_children.push(new_tfdt_box);
            } else {
                traf_children.push(tb.to_vec());
            }
        }
        if !has_tfdt && new_tfdt > 0 {
            let mut payload = vec![1, 0, 0, 0];
            payload.extend_from_slice(&new_tfdt.to_be_bytes());
            let new_tfdt_box = make_box(b"tfdt", &payload);
            local_delta += new_tfdt_box.len() as i32;
            traf_children.push(new_tfdt_box);
        }

        moof_delta += local_delta;
        let traf_payload: Vec<u8> = traf_children.into_iter().flatten().collect();
        children.push(make_box(b"traf", &traf_payload));
    }

    if moof_delta != 0 {
        for child in &mut children {
            if child.len() >= 16 && &child[4..8] == b"traf" {
                let traf_subs = iter_mem_boxes(&child[8..]);
                for (to, _th, _ts, tk) in traf_subs {
                    if &tk == b"trun" {
                        let base = 8 + to;
                        if child.len() >= base + 20 {
                            let flags = u32::from_be_bytes([
                                0,
                                child[base + 9],
                                child[base + 10],
                                child[base + 11],
                            ]);
                            if (flags & 0x0001) != 0 {
                                let old_off = i32::from_be_bytes([
                                    child[base + 16],
                                    child[base + 17],
                                    child[base + 18],
                                    child[base + 19],
                                ]);
                                let new_off = old_off.saturating_add(moof_delta);
                                child[base + 16..base + 20].copy_from_slice(&new_off.to_be_bytes());
                            }
                        }
                    }
                }
            }
        }
    }

    let payload: Vec<u8> = children.into_iter().flatten().collect();
    Ok(make_box(b"moof", &payload))
}

fn merge_fmp4_files(inputs: &[PathBuf], output_mp4: &Path) -> Result<(), String> {
    let mut base_sigs: Option<Vec<Mp4TrackSignature>> = None;
    let mut default_durs: HashMap<u32, u32> = HashMap::new();
    let mut track_timescales: HashMap<u32, u32> = HashMap::new();
    let mut init_ftyp: Option<Vec<u8>> = None;
    let mut init_moov: Option<Vec<u8>> = None;

    for (idx, p) in inputs.iter().enumerate() {
        let (_len, boxes) = collect_top_level_boxes_strict(p)?;
        let mut f = File::open(p).map_err(|e| e.to_string())?;
        let moov_box = boxes
            .iter()
            .find(|b| &b.kind == b"moov")
            .ok_or_else(|| "missing moov box".to_string())?;
        if moov_box.size > 32 * 1024 * 1024 {
            return Err("moov box too large".to_string());
        }
        let mut moov_bytes = vec![0u8; moov_box.size as usize];
        f.seek(SeekFrom::Start(moov_box.offset))
            .map_err(|e| e.to_string())?;
        f.read_exact(&mut moov_bytes).map_err(|e| e.to_string())?;
        let (sigs, durs) = extract_moov_track_sigs_and_defaults(&moov_bytes);
        if sigs.is_empty() {
            return Err("no tracks in moov".to_string());
        }
        if idx == 0 {
            if let Some(ftyp) = boxes.iter().find(|b| &b.kind == b"ftyp") {
                if ftyp.size <= 1024 * 1024 {
                    let mut fb = vec![0u8; ftyp.size as usize];
                    f.seek(SeekFrom::Start(ftyp.offset)).map_err(|e| e.to_string())?;
                    f.read_exact(&mut fb).map_err(|e| e.to_string())?;
                    init_ftyp = Some(fb);
                }
            }
            for s in &sigs {
                if s.timescale > 0 {
                    track_timescales.insert(s.track_id, s.timescale);
                }
            }
            rewrite_moov_durations_zero(&mut moov_bytes);
            init_moov = Some(moov_bytes);
            base_sigs = Some(sigs);
            default_durs = durs;
        } else if let Some(ref expected) = base_sigs {
            if &sigs != expected {
                return Err("MP4 codec parameters differ between episodes".to_string());
            }
        }
    }

    let ftyp_bytes = init_ftyp.ok_or_else(|| "missing ftyp".to_string())?;
    let moov_bytes = init_moov.ok_or_else(|| "missing moov".to_string())?;

    let out_file = File::create(output_mp4)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    let mut writer = BufWriter::with_capacity(512 * 1024, out_file);
    writer
        .write_all(&ftyp_bytes)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    writer
        .write_all(&moov_bytes)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;

    let mut seq_number: u32 = 1;
    let mut track_base_offsets: HashMap<u32, u64> = HashMap::new();
    let mut copy_buf = vec![0u8; 256 * 1024];

    for p in inputs {
        let (_len, boxes) = collect_top_level_boxes_strict(p)?;
        let mut f = File::open(p).map_err(|e| e.to_string())?;
        let mut ep_track_first_tfdt = HashMap::new();
        let mut ep_track_max_end = HashMap::new();
        let mut ep_moof_count = 0usize;

        for (bi, b) in boxes.iter().enumerate() {
            if &b.kind == b"moof" {
                ep_moof_count += 1;
                if b.size > 32 * 1024 * 1024 {
                    return Err("moof box too large".to_string());
                }
                if let Some(next_b) = boxes.get(bi + 1) {
                    if &next_b.kind != b"mdat" {
                        return Err("unexpected box between moof and mdat".to_string());
                    }
                }
                let mut raw_moof = vec![0u8; b.size as usize];
                f.seek(SeekFrom::Start(b.offset)).map_err(|e| e.to_string())?;
                f.read_exact(&mut raw_moof).map_err(|e| e.to_string())?;
                let updated = update_fmp4_moof(
                    &raw_moof,
                    seq_number,
                    &default_durs,
                    &track_timescales,
                    &track_base_offsets,
                    &mut ep_track_first_tfdt,
                    &mut ep_track_max_end,
                )?;
                seq_number = seq_number.wrapping_add(1).max(1);
                writer
                    .write_all(&updated)
                    .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
            } else if &b.kind == b"mdat" || &b.kind == b"styp" {
                f.seek(SeekFrom::Start(b.offset)).map_err(|e| e.to_string())?;
                let mut rem = b.size;
                while rem > 0 {
                    let take = rem.min(copy_buf.len() as u64) as usize;
                    f.read_exact(&mut copy_buf[..take])
                        .map_err(|e| e.to_string())?;
                    writer
                        .write_all(&copy_buf[..take])
                        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
                    rem -= take as u64;
                }
            }
        }
        if ep_moof_count == 0 {
            return Err("fMP4 episode contains no moof fragments".to_string());
        }
        for (tid, end_val) in ep_track_max_end {
            track_base_offsets.insert(tid, end_val);
        }
    }

    writer
        .flush()
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    Ok(())
}

// ============================================================================
// Pure Rust Standard MP4 -> fMP4 Lossless Merger
// ============================================================================

struct StdSampleInfo {
    offset: u64,
    size: u32,
    duration: u32,
    cts_offset: i32,
    is_sync: bool,
}

struct StdTrackTable {
    track_id: u32,
    timescale: u32,
    sig: Mp4TrackSignature,
    tkhd_box: Vec<u8>,
    mdhd_box: Vec<u8>,
    hdlr_box: Vec<u8>,
    minf_media_header_and_dinf: Vec<u8>,
    stsd_box: Vec<u8>,
    samples: Vec<StdSampleInfo>,
    total_duration: u64,
}

fn parse_u32_be(b: &[u8]) -> u32 {
    u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}

fn ensure_fragmented_ftyp_brands(raw_ftyp: &[u8]) -> Vec<u8> {
    let hdr = box_header_len(raw_ftyp);
    if raw_ftyp.len() < hdr + 8 {
        let mut payload = Vec::with_capacity(20);
        payload.extend_from_slice(b"iso5");
        payload.extend_from_slice(&0u32.to_be_bytes());
        payload.extend_from_slice(b"iso5");
        payload.extend_from_slice(b"iso6");
        payload.extend_from_slice(b"mp41");
        return make_box(b"ftyp", &payload);
    }
    let mut payload = raw_ftyp[hdr..].to_vec();
    let has_iso5 = payload[8..].chunks_exact(4).any(|c| c == b"iso5");
    let has_iso6 = payload[8..].chunks_exact(4).any(|c| c == b"iso6");
    if !has_iso5 {
        payload.extend_from_slice(b"iso5");
    }
    if !has_iso6 {
        payload.extend_from_slice(b"iso6");
    }
    make_box(b"ftyp", &payload)
}

fn parse_standard_mp4(path: &Path) -> Result<(Vec<u8>, u32, Vec<StdTrackTable>), String> {
    let (_len, boxes) = collect_top_level_boxes_strict(path)?;
    let mut f = File::open(path).map_err(|e| e.to_string())?;

    let ftyp = boxes
        .iter()
        .find(|b| &b.kind == b"ftyp")
        .ok_or_else(|| "missing ftyp".to_string())?;
    let mut ftyp_bytes = vec![0u8; ftyp.size.min(1024 * 1024) as usize];
    f.seek(SeekFrom::Start(ftyp.offset)).map_err(|e| e.to_string())?;
    f.read_exact(&mut ftyp_bytes).map_err(|e| e.to_string())?;

    let moov = boxes
        .iter()
        .find(|b| &b.kind == b"moov")
        .ok_or_else(|| "missing moov".to_string())?;
    if moov.size > 64 * 1024 * 1024 {
        return Err("moov too large".to_string());
    }
    let mut moov_bytes = vec![0u8; moov.size as usize];
    f.seek(SeekFrom::Start(moov.offset)).map_err(|e| e.to_string())?;
    f.read_exact(&mut moov_bytes).map_err(|e| e.to_string())?;

    let mut mvhd_timescale: u32 = 1000;
    let mut tracks = Vec::new();
    let moov_hdr = moov.hdr.min(moov_bytes.len());
    for (off, hdr, sz, kind) in iter_mem_boxes(&moov_bytes[moov_hdr..]) {
        let b = &moov_bytes[moov_hdr + off..moov_hdr + off + sz];
        if &kind == b"mvhd" && b.len() >= hdr + 20 {
            let ver = b[hdr];
            let ts_off = if ver == 1 { hdr + 20 } else { hdr + 12 };
            if ts_off + 4 <= b.len() {
                mvhd_timescale = parse_u32_be(&b[ts_off..ts_off + 4]).max(1);
            }
        } else if &kind == b"trak" {
            if let Some(t) = parse_std_trak(b)? {
                tracks.push(t);
            }
        }
    }
    if tracks.is_empty() {
        return Err("no supported tracks in MP4".to_string());
    }
    Ok((ftyp_bytes, mvhd_timescale, tracks))
}

fn parse_std_trak(trak: &[u8]) -> Result<Option<StdTrackTable>, String> {
    let mut track_id: u32 = 0;
    let mut tkhd_box = Vec::new();
    let mut mdhd_box = Vec::new();
    let mut hdlr_box = Vec::new();
    let mut handler_type = [0u8; 4];
    let mut timescale: u32 = 1000;
    let mut minf_hdr_dinf = Vec::new();
    let mut stsd_box = Vec::new();
    let mut stsd_payload = Vec::new();

    let mut stts_entries: Vec<(u32, u32)> = Vec::new();
    let mut ctts_entries: Vec<(u32, i32)> = Vec::new();
    let mut stsc_entries: Vec<(u32, u32)> = Vec::new();
    let mut stsz_uniform: u32 = 0;
    let mut stsz_sizes: Vec<u32> = Vec::new();
    let mut stsz_count: u32 = 0;
    let mut chunk_offsets: Vec<u64> = Vec::new();
    let mut sync_set: Option<HashSet<u32>> = None;

    let trak_hdr = box_header_len(trak).min(trak.len());
    for (to, th, ts, tk) in iter_mem_boxes(&trak[trak_hdr..]) {
        let tb = &trak[trak_hdr + to..trak_hdr + to + ts];
        if &tk == b"tkhd" && tb.len() >= th + 24 {
            tkhd_box = tb.to_vec();
            let ver = tb[th];
            let tid_off = if ver == 1 { th + 20 } else { th + 12 };
            if tid_off + 4 <= tb.len() {
                track_id = parse_u32_be(&tb[tid_off..tid_off + 4]);
            }
        } else if &tk == b"mdia" {
            for (mo, mh, ms, mk) in iter_mem_boxes(&tb[th..]) {
                let mb = &tb[th + mo..th + mo + ms];
                if &mk == b"mdhd" && mb.len() >= mh + 20 {
                    mdhd_box = mb.to_vec();
                    let ver = mb[mh];
                    let ts_off = if ver == 1 { mh + 20 } else { mh + 12 };
                    if ts_off + 4 <= mb.len() {
                        timescale = parse_u32_be(&mb[ts_off..ts_off + 4]).max(1);
                    }
                } else if &mk == b"hdlr" && mb.len() >= mh + 12 {
                    hdlr_box = mb.to_vec();
                    handler_type.copy_from_slice(&mb[mh + 8..mh + 12]);
                } else if &mk == b"minf" {
                    for (no, nh, ns, nk) in iter_mem_boxes(&mb[mh..]) {
                        let nb = &mb[mh + no..mh + no + ns];
                        if &nk != b"stbl" {
                            minf_hdr_dinf.extend_from_slice(nb);
                        } else {
                            for (so, sh, ss, sk) in iter_mem_boxes(&nb[nh..]) {
                                let sb = &nb[nh + so..nh + so + ss];
                                let sp = &sb[sh..];
                                match &sk {
                                    b"stsd" => {
                                        stsd_box = sb.to_vec();
                                        stsd_payload = sp.to_vec();
                                    }
                                    b"stts" if sp.len() >= 8 => {
                                        let count = parse_u32_be(&sp[4..8]) as usize;
                                        for i in 0..count {
                                            let off = 8 + i * 8;
                                            if off + 8 <= sp.len() {
                                                stts_entries.push((
                                                    parse_u32_be(&sp[off..off + 4]),
                                                    parse_u32_be(&sp[off + 4..off + 8]),
                                                ));
                                            }
                                        }
                                    }
                                    b"ctts" if sp.len() >= 8 => {
                                        let ver = sp[0];
                                        let count = parse_u32_be(&sp[4..8]) as usize;
                                        for i in 0..count {
                                            let off = 8 + i * 8;
                                            if off + 8 <= sp.len() {
                                                let cnt = parse_u32_be(&sp[off..off + 4]);
                                                let val = if ver == 0 {
                                                    parse_u32_be(&sp[off + 4..off + 8]) as i32
                                                } else {
                                                    i32::from_be_bytes([
                                                        sp[off + 4],
                                                        sp[off + 5],
                                                        sp[off + 6],
                                                        sp[off + 7],
                                                    ])
                                                };
                                                ctts_entries.push((cnt, val));
                                            }
                                        }
                                    }
                                    b"stsc" if sp.len() >= 8 => {
                                        let count = parse_u32_be(&sp[4..8]) as usize;
                                        for i in 0..count {
                                            let off = 8 + i * 12;
                                            if off + 12 <= sp.len() {
                                                stsc_entries.push((
                                                    parse_u32_be(&sp[off..off + 4]),
                                                    parse_u32_be(&sp[off + 4..off + 8]),
                                                ));
                                            }
                                        }
                                    }
                                    b"stsz" if sp.len() >= 12 => {
                                        stsz_uniform = parse_u32_be(&sp[4..8]);
                                        stsz_count = parse_u32_be(&sp[8..12]);
                                        if stsz_uniform == 0 {
                                            stsz_sizes.reserve((stsz_count as usize).min(2_000_000));
                                            for i in 0..(stsz_count as usize) {
                                                let off = 12 + i * 4;
                                                if off + 4 <= sp.len() {
                                                    stsz_sizes.push(parse_u32_be(&sp[off..off + 4]));
                                                }
                                            }
                                        }
                                    }
                                    b"stco" if sp.len() >= 8 => {
                                        let count = parse_u32_be(&sp[4..8]) as usize;
                                        chunk_offsets.reserve(count.min(2_000_000));
                                        for i in 0..count {
                                            let off = 8 + i * 4;
                                            if off + 4 <= sp.len() {
                                                chunk_offsets.push(parse_u32_be(&sp[off..off + 4]) as u64);
                                            }
                                        }
                                    }
                                    b"co64" if sp.len() >= 8 => {
                                        let count = parse_u32_be(&sp[4..8]) as usize;
                                        chunk_offsets.reserve(count.min(2_000_000));
                                        for i in 0..count {
                                            let off = 8 + i * 8;
                                            if off + 8 <= sp.len() {
                                                chunk_offsets.push(u64::from_be_bytes([
                                                    sp[off],
                                                    sp[off + 1],
                                                    sp[off + 2],
                                                    sp[off + 3],
                                                    sp[off + 4],
                                                    sp[off + 5],
                                                    sp[off + 6],
                                                    sp[off + 7],
                                                ]));
                                            }
                                        }
                                    }
                                    b"stss" if sp.len() >= 8 => {
                                        let count = parse_u32_be(&sp[4..8]) as usize;
                                        let mut set = HashSet::with_capacity(count);
                                        for i in 0..count {
                                            let off = 8 + i * 4;
                                            if off + 4 <= sp.len() {
                                                set.insert(parse_u32_be(&sp[off..off + 4]));
                                            }
                                        }
                                        sync_set = Some(set);
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if !matches!(&handler_type, b"vide" | b"soun") {
        return Ok(None);
    }
    if track_id == 0 || stsd_box.is_empty() || stsz_count == 0 || chunk_offsets.is_empty() {
        return Err("incomplete MP4 sample table".to_string());
    }

    // Build flat duration list
    let n = stsz_count as usize;
    let mut durations = Vec::with_capacity(n);
    for (cnt, dur) in stts_entries {
        for _ in 0..cnt {
            if durations.len() >= n {
                break;
            }
            durations.push(dur);
        }
    }
    while durations.len() < n {
        durations.push(*durations.last().unwrap_or(&0));
    }

    let mut cts_list = Vec::with_capacity(n);
    for (cnt, cts) in ctts_entries {
        for _ in 0..cnt {
            if cts_list.len() >= n {
                break;
            }
            cts_list.push(cts);
        }
    }
    cts_list.resize(n, 0);

    // Map samples to file offsets via stsc + stco
    let mut samples = Vec::with_capacity(n);
    let mut sample_idx: usize = 0;
    let mut stsc_cursor: usize = 0;
    for (chunk_idx_0, &chunk_off) in chunk_offsets.iter().enumerate() {
        let chunk_num_1 = (chunk_idx_0 + 1) as u32;
        while stsc_cursor + 1 < stsc_entries.len() && stsc_entries[stsc_cursor + 1].0 <= chunk_num_1 {
            stsc_cursor += 1;
        }
        let samples_in_chunk = stsc_entries.get(stsc_cursor).map(|e| e.1).unwrap_or(1) as usize;
        let mut offset = chunk_off;
        for _ in 0..samples_in_chunk {
            if sample_idx >= n {
                break;
            }
            let size = if stsz_uniform > 0 {
                stsz_uniform
            } else {
                *stsz_sizes.get(sample_idx).unwrap_or(&0)
            };
            let is_sync = sync_set
                .as_ref()
                .is_none_or(|s| s.contains(&((sample_idx + 1) as u32)));
            samples.push(StdSampleInfo {
                offset,
                size,
                duration: durations[sample_idx],
                cts_offset: cts_list[sample_idx],
                is_sync,
            });
            offset = offset.saturating_add(size as u64);
            sample_idx += 1;
        }
    }
    if samples.len() != n {
        return Err("MP4 chunk/sample count mismatch".to_string());
    }
    let total_duration: u64 = samples.iter().map(|s| s.duration as u64).sum();

    Ok(Some(StdTrackTable {
        track_id,
        timescale,
        sig: Mp4TrackSignature {
            track_id,
            handler_type,
            timescale,
            stsd_payload,
        },
        tkhd_box,
        mdhd_box,
        hdlr_box,
        minf_media_header_and_dinf: minf_hdr_dinf,
        stsd_box,
        samples,
        total_duration,
    }))
}

fn empty_table_box(kind: &[u8; 4], extra_zero: bool) -> Vec<u8> {
    let mut payload = vec![0u8; 8];
    if extra_zero {
        payload.extend_from_slice(&[0u8; 4]);
    }
    make_box(kind, &payload)
}

fn build_fragmented_moov(
    mvhd_timescale: u32,
    total_mvhd_duration: u64,
    tracks: &[StdTrackTable],
) -> Vec<u8> {
    let mut moov_children = Vec::new();
    // Minimal mvhd v1
    let mut mvhd = Vec::with_capacity(112);
    mvhd.extend_from_slice(&[1, 0, 0, 0]);
    mvhd.extend_from_slice(&[0u8; 16]); // creation + modification
    mvhd.extend_from_slice(&mvhd_timescale.to_be_bytes());
    mvhd.extend_from_slice(&total_mvhd_duration.to_be_bytes());
    mvhd.extend_from_slice(&0x0001_0000u32.to_be_bytes()); // rate 1.0
    mvhd.extend_from_slice(&0x0100u16.to_be_bytes()); // volume 1.0
    mvhd.extend_from_slice(&[0u8; 10]); // reserved
    let matrix: [u32; 9] = [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000];
    for m in matrix {
        mvhd.extend_from_slice(&m.to_be_bytes());
    }
    mvhd.extend_from_slice(&[0u8; 24]); // pre_defined
    let next_tid = tracks.iter().map(|t| t.track_id).max().unwrap_or(1) + 1;
    mvhd.extend_from_slice(&next_tid.to_be_bytes());
    moov_children.push(make_box(b"mvhd", &mvhd));

    for t in tracks {
        let mut stbl_payload = Vec::new();
        stbl_payload.extend_from_slice(&t.stsd_box);
        stbl_payload.extend_from_slice(&empty_table_box(b"stts", false));
        stbl_payload.extend_from_slice(&empty_table_box(b"stsc", false));
        stbl_payload.extend_from_slice(&empty_table_box(b"stsz", true));
        stbl_payload.extend_from_slice(&empty_table_box(b"stco", false));
        let stbl = make_box(b"stbl", &stbl_payload);

        let mut minf_payload = t.minf_media_header_and_dinf.clone();
        minf_payload.extend_from_slice(&stbl);
        let minf = make_box(b"minf", &minf_payload);

        let mut mdhd = t.mdhd_box.clone();
        if mdhd.len() >= 12 {
            let ver = mdhd[8];
            if ver == 0 && mdhd.len() >= 28 {
                mdhd[24..28].fill(0);
            } else if ver == 1 && mdhd.len() >= 40 {
                mdhd[32..40].fill(0);
            }
        }
        let mut mdia_payload = mdhd;
        mdia_payload.extend_from_slice(&t.hdlr_box);
        mdia_payload.extend_from_slice(&minf);
        let mdia = make_box(b"mdia", &mdia_payload);

        let mut tkhd = t.tkhd_box.clone();
        if tkhd.len() >= 12 {
            let ver = tkhd[8];
            if ver == 0 && tkhd.len() >= 32 {
                tkhd[28..32].fill(0);
            } else if ver == 1 && tkhd.len() >= 44 {
                tkhd[36..44].fill(0);
            }
        }
        let mut trak_payload = tkhd;
        trak_payload.extend_from_slice(&mdia);
        moov_children.push(make_box(b"trak", &trak_payload));
    }

    let mut mvex_payload = Vec::new();
    for t in tracks {
        let mut trex = vec![0u8; 24];
        trex[4..8].copy_from_slice(&t.track_id.to_be_bytes());
        trex[8..12].copy_from_slice(&1u32.to_be_bytes()); // default_sample_description_index
        mvex_payload.extend_from_slice(&make_box(b"trex", &trex));
    }
    moov_children.push(make_box(b"mvex", &mvex_payload));

    let payload: Vec<u8> = moov_children.into_iter().flatten().collect();
    make_box(b"moov", &payload)
}

fn emit_track_fragment(
    writer: &mut BufWriter<File>,
    src_file: &mut File,
    seq_number: u32,
    track_id: u32,
    base_decode_time: u64,
    samples: &[StdSampleInfo],
    copy_buf: &mut Vec<u8>,
) -> Result<(), String> {
    if samples.is_empty() {
        return Ok(());
    }
    let has_cts = samples.iter().any(|s| s.cts_offset != 0);
    let has_neg_cts = samples.iter().any(|s| s.cts_offset < 0);
    let ver: u8 = if has_neg_cts { 1 } else { 0 };
    let flags: u32 = 0x0001 | 0x0100 | 0x0200 | 0x0400 | if has_cts { 0x0800 } else { 0 };

    let mut mfhd = vec![0u8; 8];
    mfhd[4..8].copy_from_slice(&seq_number.to_be_bytes());
    let mfhd_box = make_box(b"mfhd", &mfhd);

    let mut tfhd = vec![0u8; 8];
    // default-base-is-moof = 0x020000
    tfhd[1] = 0x02;
    tfhd[4..8].copy_from_slice(&track_id.to_be_bytes());
    let tfhd_box = make_box(b"tfhd", &tfhd);

    let mut tfdt = Vec::with_capacity(12);
    tfdt.extend_from_slice(&[1, 0, 0, 0]);
    tfdt.extend_from_slice(&base_decode_time.to_be_bytes());
    let tfdt_box = make_box(b"tfdt", &tfdt);

    let mut trun_payload = Vec::with_capacity(12 + samples.len() * 16);
    trun_payload.push(ver);
    trun_payload.push(((flags >> 16) & 0xFF) as u8);
    trun_payload.push(((flags >> 8) & 0xFF) as u8);
    trun_payload.push((flags & 0xFF) as u8);
    trun_payload.extend_from_slice(&(samples.len() as u32).to_be_bytes());
    trun_payload.extend_from_slice(&[0u8; 4]); // placeholder data_offset

    let mut total_data_bytes: u64 = 0;
    for s in samples {
        total_data_bytes = total_data_bytes.saturating_add(s.size as u64);
        trun_payload.extend_from_slice(&s.duration.to_be_bytes());
        trun_payload.extend_from_slice(&s.size.to_be_bytes());
        let sample_flags: u32 = if s.is_sync { 0x0200_0000 } else { 0x0101_0000 };
        trun_payload.extend_from_slice(&sample_flags.to_be_bytes());
        if has_cts {
            trun_payload.extend_from_slice(&s.cts_offset.to_be_bytes());
        }
    }

    let mdat_total = 8u64.saturating_add(total_data_bytes);
    let mdat_hdr_size: usize = if mdat_total <= u32::MAX as u64 { 8 } else { 16 };
    let trun_size = 8 + trun_payload.len();
    let traf_size = 8 + tfhd_box.len() + tfdt_box.len() + trun_size;
    let moof_size = 8 + mfhd_box.len() + traf_size;
    let data_offset = (moof_size + mdat_hdr_size) as i32; // + mdat header
    trun_payload[8..12].copy_from_slice(&data_offset.to_be_bytes());
    let trun_box = make_box(b"trun", &trun_payload);

    let mut traf_payload = Vec::with_capacity(traf_size);
    traf_payload.extend_from_slice(&tfhd_box);
    traf_payload.extend_from_slice(&tfdt_box);
    traf_payload.extend_from_slice(&trun_box);
    let traf_box = make_box(b"traf", &traf_payload);

    let mut moof_payload = Vec::with_capacity(moof_size);
    moof_payload.extend_from_slice(&mfhd_box);
    moof_payload.extend_from_slice(&traf_box);
    let moof_box = make_box(b"moof", &moof_payload);

    writer
        .write_all(&moof_box)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;

    if mdat_total <= u32::MAX as u64 {
        writer
            .write_all(&(mdat_total as u32).to_be_bytes())
            .map_err(|e| e.to_string())?;
        writer.write_all(b"mdat").map_err(|e| e.to_string())?;
    } else {
        let large = 16u64.saturating_add(total_data_bytes);
        writer.write_all(&1u32.to_be_bytes()).map_err(|e| e.to_string())?;
        writer.write_all(b"mdat").map_err(|e| e.to_string())?;
        writer.write_all(&large.to_be_bytes()).map_err(|e| e.to_string())?;
    }

    for s in samples {
        let sz = s.size as usize;
        if sz == 0 {
            continue;
        }
        if copy_buf.len() < sz {
            copy_buf.resize(sz, 0);
        }
        src_file
            .seek(SeekFrom::Start(s.offset))
            .map_err(|e| e.to_string())?;
        src_file
            .read_exact(&mut copy_buf[..sz])
            .map_err(|e| e.to_string())?;
        writer
            .write_all(&copy_buf[..sz])
            .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    }
    Ok(())
}

fn merge_standard_mp4_to_fmp4(inputs: &[PathBuf], output_mp4: &Path) -> Result<(), String> {
    let mut parsed_episodes = Vec::with_capacity(inputs.len());
    let mut base_sigs: Option<Vec<Mp4TrackSignature>> = None;

    for (idx, p) in inputs.iter().enumerate() {
        let (ftyp, mvhd_ts, tracks) = parse_standard_mp4(p)?;
        let sigs: Vec<Mp4TrackSignature> = tracks.iter().map(|t| t.sig.clone()).collect();
        if idx == 0 {
            base_sigs = Some(sigs);
        } else if let Some(ref expected) = base_sigs {
            if &sigs != expected {
                return Err("MP4 codec parameters differ between episodes".to_string());
            }
        }
        parsed_episodes.push((ftyp, mvhd_ts, tracks));
    }

    let (first_ftyp, first_mvhd_ts, first_tracks) = &parsed_episodes[0];
    let out_ftyp = ensure_fragmented_ftyp_brands(first_ftyp);
    let total_mvhd_duration: u64 = parsed_episodes
        .iter()
        .map(|(_, _, tracks)| {
            tracks
                .iter()
                .map(|t| (t.total_duration.saturating_mul(*first_mvhd_ts as u64)) / t.timescale as u64)
                .max()
                .unwrap_or(0)
        })
        .sum();
    let moov_bytes = build_fragmented_moov(*first_mvhd_ts, total_mvhd_duration, first_tracks);

    let out_file = File::create(output_mp4)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    let mut writer = BufWriter::with_capacity(512 * 1024, out_file);
    writer
        .write_all(&out_ftyp)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    writer
        .write_all(&moov_bytes)
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;

    let mut seq_number: u32 = 1;
    let mut track_base_times: HashMap<u32, u64> = HashMap::new();
    let mut copy_buf = vec![0u8; 256 * 1024];

    for (ep_idx, (_, _, tracks)) in parsed_episodes.iter().enumerate() {
        let mut src_file = File::open(&inputs[ep_idx]).map_err(|e| e.to_string())?;
        let driver_idx = tracks
            .iter()
            .position(|t| &t.sig.handler_type == b"vide")
            .unwrap_or(0);
        let mut cursors: Vec<usize> = vec![0; tracks.len()];
        let mut ep_elapsed_ticks: Vec<u64> = vec![0; tracks.len()];
        let mut cumulative_base: Vec<u64> = tracks
            .iter()
            .map(|t| track_base_times.get(&t.track_id).copied().unwrap_or(0))
            .collect();

        loop {
            let drv = &tracks[driver_idx];
            if cursors[driver_idx] < drv.samples.len() {
                let drv_start = cursors[driver_idx];
                let bucket_target_dur = (drv.timescale as u64).saturating_mul(2).max(1);
                let mut drv_end = drv_start;
                let mut chunk_dur: u64 = 0;
                while drv_end < drv.samples.len() {
                    chunk_dur = chunk_dur.saturating_add(drv.samples[drv_end].duration as u64);
                    drv_end += 1;
                    if chunk_dur >= bucket_target_dur {
                        break;
                    }
                }
                let slice = &drv.samples[drv_start..drv_end];
                emit_track_fragment(
                    &mut writer,
                    &mut src_file,
                    seq_number,
                    drv.track_id,
                    cumulative_base[driver_idx],
                    slice,
                    &mut copy_buf,
                )?;
                seq_number = seq_number.wrapping_add(1).max(1);
                cursors[driver_idx] = drv_end;
                ep_elapsed_ticks[driver_idx] = ep_elapsed_ticks[driver_idx].saturating_add(chunk_dur);
                cumulative_base[driver_idx] = cumulative_base[driver_idx].saturating_add(chunk_dur);

                let driver_done = drv_end >= drv.samples.len();
                let target_ms = (ep_elapsed_ticks[driver_idx].saturating_mul(1000))
                    / (drv.timescale as u64).max(1);

                for (ti, t) in tracks.iter().enumerate() {
                    if ti == driver_idx || cursors[ti] >= t.samples.len() {
                        continue;
                    }
                    let start = cursors[ti];
                    let target_ticks = (target_ms.saturating_mul(t.timescale as u64)) / 1000;
                    let mut end = start;
                    let mut sub_dur: u64 = 0;
                    if driver_done {
                        end = t.samples.len();
                        sub_dur = t.samples[start..end]
                            .iter()
                            .map(|s| s.duration as u64)
                            .sum();
                    } else {
                        while end < t.samples.len()
                            && ep_elapsed_ticks[ti].saturating_add(sub_dur) < target_ticks
                        {
                            sub_dur = sub_dur.saturating_add(t.samples[end].duration as u64);
                            end += 1;
                        }
                    }
                    if end > start {
                        emit_track_fragment(
                            &mut writer,
                            &mut src_file,
                            seq_number,
                            t.track_id,
                            cumulative_base[ti],
                            &t.samples[start..end],
                            &mut copy_buf,
                        )?;
                        seq_number = seq_number.wrapping_add(1).max(1);
                        cursors[ti] = end;
                        ep_elapsed_ticks[ti] = ep_elapsed_ticks[ti].saturating_add(sub_dur);
                        cumulative_base[ti] = cumulative_base[ti].saturating_add(sub_dur);
                    }
                }
            } else {
                let mut any_left = false;
                for (ti, t) in tracks.iter().enumerate() {
                    if cursors[ti] < t.samples.len() {
                        any_left = true;
                        let start = cursors[ti];
                        let end = t.samples.len();
                        let sub_dur: u64 = t.samples[start..end]
                            .iter()
                            .map(|s| s.duration as u64)
                            .sum();
                        emit_track_fragment(
                            &mut writer,
                            &mut src_file,
                            seq_number,
                            t.track_id,
                            cumulative_base[ti],
                            &t.samples[start..end],
                            &mut copy_buf,
                        )?;
                        seq_number = seq_number.wrapping_add(1).max(1);
                        cursors[ti] = end;
                        cumulative_base[ti] = cumulative_base[ti].saturating_add(sub_dur);
                    }
                }
                if !any_left {
                    break;
                }
            }
        }

        for (ti, t) in tracks.iter().enumerate() {
            track_base_times.insert(t.track_id, cumulative_base[ti]);
        }
    }

    writer
        .flush()
        .map_err(|e| i18n_err::fmt1("error.extDownloadWriteFailed", e.to_string()))?;
    Ok(())
}

#[cfg(test)]
mod transcode_plan_tests {
    use super::*;

    #[test]
    fn picks_highest_quality_spec_across_mixed_episodes() {
        let probes = vec![
            MediaProbeInfo {
                duration_secs: Some(60.0),
                video_codec: Some("h264".to_string()),
                width: Some(1280),
                height: Some(720),
                fps: Some(25.0),
                audio_codec: Some("aac".to_string()),
                audio_rate: Some(44_100),
                audio_channels: Some(2),
                video_timescale: Some(90_000),
            },
            MediaProbeInfo {
                duration_secs: Some(65.0),
                video_codec: Some("hevc".to_string()),
                width: Some(1920),
                height: Some(1080),
                fps: Some(30.0),
                audio_codec: Some("aac".to_string()),
                audio_rate: Some(48_000),
                audio_channels: Some(2),
                video_timescale: Some(90_000),
            },
        ];
        let plan = build_transcode_plan(&probes, None, "mismatch");
        assert_eq!(plan.target_width, 1920);
        assert_eq!(plan.target_height, 1080);
        assert_eq!(plan.target_video_codec, "hevc");
        assert_eq!(plan.target_audio_rate, 48_000);
        assert_eq!(plan.target_audio_channels, 2);
        assert!((plan.target_fps - 30.0).abs() < 0.01);
        assert_eq!(plan.mismatched_count, 1);
        assert_eq!(plan.total_episodes, 2);
        assert!(plan.reason_detail.contains("1280x720"));
        assert!(plan.reason_detail.contains("1920x1080"));
    }

    #[test]
    fn gpu_first_encoder_chain_falls_back_to_cpu() {
        let mut avail = HashSet::new();
        for name in [
            "hevc_nvenc",
            "hevc_qsv",
            "hevc_amf",
            "hevc_videotoolbox",
            "libx265",
            "h264_nvenc",
            "h264_qsv",
            "h264_amf",
            "h264_videotoolbox",
            "libx264",
        ] {
            avail.insert(name.to_string());
        }
        let hevc = select_video_encoder_chain("hevc", &avail);
        assert!(hevc.len() >= 2);
        assert_ne!(hevc[0], "libx265");
        assert_eq!(*hevc.last().unwrap(), "libx265");

        let h264 = select_video_encoder_chain("h264", &avail);
        assert!(h264.len() >= 2);
        assert_ne!(h264[0], "libx264");
        assert_eq!(*h264.last().unwrap(), "libx264");

        // When no GPU encoders exist in ffmpeg, falls back cleanly to CPU only.
        let mut cpu_only = HashSet::new();
        cpu_only.insert("libx264".to_string());
        assert_eq!(select_video_encoder_chain("h264", &cpu_only), vec!["libx264"]);
    }

    #[cfg(unix)]
    #[test]
    fn run_cancellable_ffmpeg_kills_running_child_on_cancel() {
        use std::sync::Arc;
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_bg = Arc::clone(&cancel);
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(120));
            cancel_bg.store(true, Ordering::Release);
        });
        let started = std::time::Instant::now();
        let mut cmd = Command::new("sleep");
        cmd.arg("30");
        let res = run_cancellable_ffmpeg(&mut cmd, Some(&cancel));
        assert!(res.is_err());
        assert!(
            started.elapsed() < std::time::Duration::from_secs(3),
            "child process was not killed promptly on cancel"
        );
    }
}

