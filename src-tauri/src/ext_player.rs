//! Independent desktop playback window controller (`ext-player`).
//!
//! Creates a top-level decorated Tauri `WebviewWindow` that shares `"main"`'s
//! origin, `localStorage`, and media protocol routes without being clipped or
//! confined inside the main application frame. On mobile / OHOS targets, all
//! Tauri commands compile cleanly as no-op stubs.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

pub const EXT_PLAYER_LABEL: &str = "ext-player";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtPlayerSessionPayload {
    pub video_id: i64,
    pub kind: String,
    pub title: String,
    pub window_title: String,
    pub cover_url: Option<String>,
    pub ep: u32,
    pub episodes: Vec<Value>,
    pub raw_play_url: String,
    pub play_url: String,
    pub hevc_url: Option<String>,
    #[serde(default)]
    pub prefer_hevc: bool,
    pub quality_label: Option<String>,
    pub width: u32,
    pub height: u32,
    pub stage_width: Option<f64>,
    pub stage_height: Option<f64>,
    pub landscape_video: bool,
    pub start_time: f64,
    pub paused: bool,
    pub duration: f64,
    pub rate: f64,
    pub muted: bool,
    pub volume: f64,
    pub entered_mode: String,
    pub origin_tab: String,
    pub origin_stack_len: usize,
    pub origin_kind: String,
    pub line_epoch: u64,
    pub always_on_top: bool,
    #[serde(default)]
    pub open_seq: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtPlayerLiveState {
    pub video_id: i64,
    pub kind: String,
    pub title: String,
    pub ep: u32,
    pub time_sec: f64,
    pub duration: f64,
    pub paused: bool,
    pub rate: f64,
    pub muted: bool,
    pub volume: f64,
    pub origin_tab: String,
    pub origin_stack_len: usize,
    pub origin_kind: String,
    pub entered_mode: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtPlayerStateSync {
    pub video_id: i64,
    pub ep: u32,
    pub time_sec: f64,
    pub duration: f64,
    pub paused: bool,
    pub rate: f64,
    pub muted: bool,
    pub volume: f64,
    pub window_title: Option<String>,
}

#[cfg(all(desktop, not(target_env = "ohos")))]
mod imp {
    use super::{
        ExtPlayerLiveState, ExtPlayerSessionPayload, ExtPlayerStateSync, EXT_PLAYER_LABEL,
    };
    use once_cell::sync::Lazy;
    use serde_json::Value;
    use std::sync::Mutex;
    use tauri::window::Color;
    use tauri::{
        AppHandle, Emitter, LogicalSize, Manager, Monitor, PhysicalPosition, Size, Theme,
        WebviewUrl, WebviewWindowBuilder, WindowEvent,
    };

    #[derive(Default)]
    struct ExtPlayerRuntime {
        session: Option<ExtPlayerSessionPayload>,
        live: Option<ExtPlayerLiveState>,
        active_gen: u64,
        suppressed_destroy_gen: u64,
        open_seq: u64,
        last_pos: Option<PhysicalPosition<i32>>,
        last_ratio: Option<f64>,
    }

    static RUNTIME: Lazy<Mutex<ExtPlayerRuntime>> =
        Lazy::new(|| Mutex::new(ExtPlayerRuntime::default()));
    static WINDOW_OP_LOCK: Lazy<tokio::sync::Mutex<()>> =
        Lazy::new(|| tokio::sync::Mutex::new(()));

    #[derive(Clone, Copy)]
    struct WorkArea {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        scale: f64,
    }

    fn lock_runtime() -> std::sync::MutexGuard<'static, ExtPlayerRuntime> {
        RUNTIME.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn work_area_from_monitor(monitor: &Monitor) -> Option<WorkArea> {
        let raw_scale = monitor.scale_factor();
        let scale = if raw_scale.is_finite() && raw_scale > 0.0 {
            raw_scale
        } else {
            1.0
        };
        let area = monitor.work_area();
        let (pos, size) = if area.size.width > 0 && area.size.height > 0 {
            (area.position, area.size)
        } else {
            (*monitor.position(), *monitor.size())
        };
        let width = (size.width as f64) / scale;
        let height = (size.height as f64) / scale;
        if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            return None;
        }
        Some(WorkArea {
            x: (pos.x as f64) / scale,
            y: (pos.y as f64) / scale,
            width,
            height,
            scale,
        })
    }

    fn main_work_area(app: &AppHandle) -> WorkArea {
        if let Some(win) = app.get_window("main") {
            let monitor = win
                .current_monitor()
                .ok()
                .flatten()
                .or_else(|| win.primary_monitor().ok().flatten());
            if let Some(ref m) = monitor {
                if let Some(area) = work_area_from_monitor(m) {
                    return area;
                }
            }
        }
        if let Ok(monitors) = app.available_monitors() {
            if let Some(area) = monitors.iter().find_map(work_area_from_monitor) {
                return area;
            }
        }
        WorkArea {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
            scale: 1.0,
        }
    }

    fn compute_ratio(width: u32, height: u32, landscape_video: bool) -> f64 {
        let raw = if width > 0 && height > 0 {
            (width as f64) / (height as f64)
        } else if landscape_video {
            16.0 / 9.0
        } else {
            9.0 / 16.0
        };
        raw.clamp(9.0 / 21.0, 21.0 / 9.0)
    }

    fn compute_target_size(
        width: u32,
        height: u32,
        landscape_video: bool,
        stage_width: Option<f64>,
        stage_height: Option<f64>,
        area: WorkArea,
    ) -> (f64, f64, f64) {
        let ratio = compute_ratio(width, height, landscape_video);
        let max_w = (area.width * 0.86).max(480.0);
        let max_h = ((area.height - 40.0) * 0.88).max(420.0);

        let (mut w, mut h) = if ratio >= 1.05 {
            let min_w = 760.0_f64.min(max_w);
            let base_w = stage_width
                .filter(|v| v.is_finite() && *v > 200.0)
                .unwrap_or(area.width * 0.64)
                .clamp(min_w, max_w);
            let mut calc_w = base_w.round();
            let mut calc_h = (calc_w / ratio).round();
            if calc_h > max_h {
                calc_h = max_h.round();
                calc_w = (calc_h * ratio).round();
            }
            (calc_w, calc_h)
        } else if ratio <= 0.95 {
            let min_h = 620.0_f64.min(max_h);
            let base_h = stage_height
                .filter(|v| v.is_finite() && *v > 240.0)
                .unwrap_or(area.height * 0.82)
                .clamp(min_h, max_h);
            let mut calc_h = base_h.round();
            let calc_w = (calc_h * ratio)
                .round()
                .clamp(380.0_f64.min(max_w), max_w);
            let expected_h = (calc_w / ratio).round();
            if expected_h <= max_h && expected_h >= min_h {
                calc_h = expected_h;
            }
            (calc_w, calc_h)
        } else {
            let cap = max_w.min(max_h);
            let min_sq = 560.0_f64.min(cap);
            let base = stage_height
                .filter(|v| v.is_finite() && *v > 240.0)
                .unwrap_or(area.height * 0.72)
                .clamp(min_sq, cap);
            let calc_w = base.round();
            let calc_h = (calc_w / ratio).round().min(max_h);
            (calc_w, calc_h)
        };

        w = w.max(360.0).min(max_w).round();
        h = h.max(260.0).min(max_h).round();
        (w, h, ratio)
    }

    fn resolve_saved_logical_pos(
        app: &AppHandle,
        saved: PhysicalPosition<i32>,
        win_w: f64,
        win_h: f64,
    ) -> Option<(f64, f64)> {
        if saved.x <= -10000 || saved.y <= -10000 {
            return None;
        }
        let monitors = app.available_monitors().ok()?;
        for monitor in &monitors {
            let Some(area) = work_area_from_monitor(monitor) else {
                continue;
            };
            let lx = (saved.x as f64) / area.scale;
            let ly = (saved.y as f64) / area.scale;
            let overlap_x = (lx + win_w).min(area.x + area.width) - lx.max(area.x);
            let overlap_y = (ly + win_h).min(area.y + area.height) - ly.max(area.y);
            if overlap_x >= 100.0 && overlap_y >= 60.0 {
                return Some((lx.round(), ly.round()));
            }
        }
        None
    }

    fn compute_initial_position(
        app: &AppHandle,
        win_w: f64,
        win_h: f64,
        area: WorkArea,
        last_pos: Option<PhysicalPosition<i32>>,
    ) -> (f64, f64) {
        if let Some(saved) = last_pos {
            if let Some(pos) = resolve_saved_logical_pos(app, saved, win_w, win_h) {
                return pos;
            }
        }
        let gap = 16.0;
        let max_y = (area.y + area.height - win_h - 36.0).max(area.y);
        if let Some(main_win) = app.get_window("main") {
            if let (Ok(pos), Ok(size)) = (main_win.outer_position(), main_win.outer_size()) {
                let scale = main_win
                    .scale_factor()
                    .ok()
                    .filter(|s| s.is_finite() && *s > 0.0)
                    .unwrap_or(area.scale);
                let mx = (pos.x as f64) / scale;
                let my = (pos.y as f64) / scale;
                let mw = (size.width as f64) / scale;
                let right_x = mx + mw + gap;
                if right_x + win_w <= area.x + area.width {
                    return (right_x.round(), my.clamp(area.y, max_y).round());
                }
                let left_x = mx - gap - win_w;
                if left_x >= area.x {
                    return (left_x.round(), my.clamp(area.y, max_y).round());
                }
            }
        }
        let fallback_x = area.x + ((area.width - win_w) * 0.72).max(16.0);
        let fallback_y = area.y + ((area.height - win_h - 36.0) * 0.46).max(16.0);
        (fallback_x.round(), fallback_y.round())
    }

    fn focus_main(app: &AppHandle) {
        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        crate::linux_activation::focus_main_window(app, None);
        #[cfg(not(all(target_os = "linux", not(target_env = "ohos"))))]
        if let Some(win) = app.get_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
    }

    fn live_from_session(s: &ExtPlayerSessionPayload) -> ExtPlayerLiveState {
        ExtPlayerLiveState {
            video_id: s.video_id,
            kind: s.kind.clone(),
            title: s.title.clone(),
            ep: s.ep,
            time_sec: if s.start_time.is_finite() && s.start_time >= 0.0 {
                s.start_time
            } else {
                0.0
            },
            duration: if s.duration.is_finite() && s.duration >= 0.0 {
                s.duration
            } else {
                0.0
            },
            paused: s.paused,
            rate: if s.rate.is_finite() && s.rate > 0.0 {
                s.rate
            } else {
                1.0
            },
            muted: s.muted,
            volume: if s.volume.is_finite() {
                s.volume.clamp(0.0, 1.0)
            } else {
                1.0
            },
            origin_tab: s.origin_tab.clone(),
            origin_stack_len: s.origin_stack_len,
            origin_kind: s.origin_kind.clone(),
            entered_mode: s.entered_mode.clone(),
        }
    }

    fn merge_sync_state(
        sync: &ExtPlayerStateSync,
        session: Option<&ExtPlayerSessionPayload>,
        live: Option<&ExtPlayerLiveState>,
    ) -> ExtPlayerLiveState {
        ExtPlayerLiveState {
            video_id: sync.video_id,
            kind: live
                .map(|l| l.kind.clone())
                .or_else(|| session.map(|s| s.kind.clone()))
                .unwrap_or_else(|| "video".to_string()),
            title: live
                .map(|l| l.title.clone())
                .or_else(|| session.map(|s| s.title.clone()))
                .unwrap_or_default(),
            ep: sync.ep,
            time_sec: if sync.time_sec.is_finite() && sync.time_sec >= 0.0 {
                sync.time_sec
            } else {
                0.0
            },
            duration: if sync.duration.is_finite() && sync.duration >= 0.0 {
                sync.duration
            } else {
                0.0
            },
            paused: sync.paused,
            rate: if sync.rate.is_finite() && sync.rate > 0.0 {
                sync.rate
            } else {
                1.0
            },
            muted: sync.muted,
            volume: if sync.volume.is_finite() {
                sync.volume.clamp(0.0, 1.0)
            } else {
                1.0
            },
            origin_tab: live
                .map(|l| l.origin_tab.clone())
                .or_else(|| session.map(|s| s.origin_tab.clone()))
                .unwrap_or_else(|| "home".to_string()),
            origin_stack_len: live
                .map(|l| l.origin_stack_len)
                .or_else(|| session.map(|s| s.origin_stack_len))
                .unwrap_or(0),
            origin_kind: live
                .map(|l| l.origin_kind.clone())
                .or_else(|| session.map(|s| s.origin_kind.clone()))
                .unwrap_or_else(|| "home".to_string()),
            entered_mode: live
                .map(|l| l.entered_mode.clone())
                .or_else(|| session.map(|s| s.entered_mode.clone()))
                .unwrap_or_else(|| "manual".to_string()),
        }
    }

    fn open_blocking(app: AppHandle, mut payload: ExtPlayerSessionPayload) -> Result<(), String> {
        let area = main_work_area(&app);
        let (win_w, win_h, new_ratio) = compute_target_size(
            payload.width,
            payload.height,
            payload.landscape_video,
            payload.stage_width,
            payload.stage_height,
            area,
        );

        let (last_pos, prev_ratio) = {
            let mut st = lock_runtime();
            st.open_seq = st.open_seq.wrapping_add(1);
            payload.open_seq = st.open_seq;
            let lp = st.last_pos;
            let pr = st.last_ratio;
            st.last_ratio = Some(new_ratio);
            st.live = Some(live_from_session(&payload));
            st.session = Some(payload.clone());
            (lp, pr)
        };

        if let Some(existing) = app.get_webview_window(EXT_PLAYER_LABEL) {
            let _ = existing.set_title(&payload.window_title);
            let _ = existing.set_always_on_top(payload.always_on_top);
            let is_max = existing.is_maximized().unwrap_or(false);
            let is_fs = existing.is_fullscreen().unwrap_or(false);
            if !is_max && !is_fs && prev_ratio.is_none_or(|r| (r - new_ratio).abs() > 0.08) {
                let _ = existing.set_size(Size::Logical(LogicalSize::new(win_w, win_h)));
            }
            if existing.is_minimized().unwrap_or(false) {
                let _ = existing.unminimize();
            }
            let _ = existing.show();
            if payload.entered_mode == "manual" {
                let _ = existing.set_focus();
            }
            let _ = app.emit("hg:ext-player-session", &payload);
            return Ok(());
        }

        let (pos_x, pos_y) = compute_initial_position(&app, win_w, win_h, area, last_pos);
        let my_gen = {
            let mut st = lock_runtime();
            st.active_gen = st.active_gen.wrapping_add(1);
            st.suppressed_destroy_gen = 0;
            st.active_gen
        };

        let title = if payload.window_title.trim().is_empty() {
            "HGhubX".to_string()
        } else {
            payload.window_title.clone()
        };

        let builder =
            WebviewWindowBuilder::new(&app, EXT_PLAYER_LABEL, WebviewUrl::App("index.html".into()))
                .title(&title)
                .inner_size(win_w, win_h)
                .min_inner_size(360.0, 260.0)
                .position(pos_x, pos_y)
                .visible(true)
                .decorations(true)
                .resizable(true)
                .minimizable(true)
                .maximizable(true)
                .always_on_top(payload.always_on_top)
                .theme(Some(Theme::Dark))
                .background_color(Color(0, 0, 0, 255))
                .focused(payload.entered_mode == "manual")
                .initialization_script("window.__HG_EXT_PLAYER_WINDOW__ = true;");

        let win = match builder.build() {
            Ok(w) => w,
            Err(e) => {
                let mut st = lock_runtime();
                if st.active_gen == my_gen {
                    st.session = None;
                    st.live = None;
                }
                return Err(e.to_string());
            }
        };

        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        if let Some(wv) = app.get_webview(EXT_PLAYER_LABEL) {
            crate::linux_webview::configure(&wv);
        }

        let app_for_ev = app.clone();
        win.on_window_event(move |event| match event {
            WindowEvent::Moved(pos) => {
                if pos.x > -10000 && pos.y > -10000 {
                    let mut st = lock_runtime();
                    if st.active_gen == my_gen {
                        st.last_pos = Some(*pos);
                    }
                }
            }
            WindowEvent::Destroyed => {
                let closed_live = {
                    let mut st = lock_runtime();
                    if st.active_gen != my_gen {
                        return;
                    }
                    if st.suppressed_destroy_gen == my_gen {
                        None
                    } else {
                        st.session = None;
                        st.live.take()
                    }
                };
                if let Some(live_state) = closed_live {
                    let _ = app_for_ev.emit("hg:ext-player-closed", &live_state);
                }
            }
            _ => {}
        });

        Ok(())
    }

    pub async fn open(app: AppHandle, payload: ExtPlayerSessionPayload) -> Result<(), String> {
        let _op = WINDOW_OP_LOCK.lock().await;
        tokio::task::spawn_blocking(move || open_blocking(app, payload))
            .await
            .map_err(|e| e.to_string())?
    }

    pub async fn get_session() -> Result<Option<ExtPlayerSessionPayload>, String> {
        let st = lock_runtime();
        Ok(st.session.clone())
    }

    pub async fn sync_state(app: AppHandle, state: ExtPlayerStateSync) -> Result<(), String> {
        let new_title = state
            .window_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let title_changed = {
            let mut st = lock_runtime();
            let merged = merge_sync_state(&state, st.session.as_ref(), st.live.as_ref());
            if let Some(ref mut s) = st.session {
                s.ep = merged.ep;
                s.start_time = merged.time_sec;
                s.duration = merged.duration;
                s.paused = merged.paused;
                s.rate = merged.rate;
                s.muted = merged.muted;
                s.volume = merged.volume;
            }
            st.live = Some(merged);
            if let Some(ref next_t) = new_title {
                if let Some(ref mut s) = st.session {
                    if s.window_title != *next_t {
                        s.window_title = next_t.clone();
                        Some(next_t.clone())
                    } else {
                        None
                    }
                } else {
                    Some(next_t.clone())
                }
            } else {
                None
            }
        };
        if let Some(next_title) = title_changed {
            let _ = tokio::task::spawn_blocking(move || {
                if let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) {
                    let _ = win.set_title(&next_title);
                }
            })
            .await;
        }
        Ok(())
    }

    pub async fn handback(
        app: AppHandle,
        state: ExtPlayerStateSync,
    ) -> Result<ExtPlayerLiveState, String> {
        let _op = WINDOW_OP_LOCK.lock().await;
        let handback_state = {
            let mut st = lock_runtime();
            let merged = merge_sync_state(&state, st.session.as_ref(), st.live.as_ref());
            st.suppressed_destroy_gen = st.active_gen;
            st.session = None;
            st.live = None;
            merged
        };
        let _ = app.emit("hg:ext-player-handback", &handback_state);
        let app_for_win = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            focus_main(&app_for_win);
            if let Some(win) = app_for_win.get_webview_window(EXT_PLAYER_LABEL) {
                let _ = win.destroy();
            }
        })
        .await;
        Ok(handback_state)
    }

    pub async fn close(app: AppHandle) -> Result<Option<ExtPlayerLiveState>, String> {
        let _op = WINDOW_OP_LOCK.lock().await;
        let live_state = {
            let mut st = lock_runtime();
            st.suppressed_destroy_gen = st.active_gen;
            st.session = None;
            st.live.take()
        };
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) {
                let _ = win.destroy();
            }
        })
        .await;
        Ok(live_state)
    }

    fn resize_for_video_blocking(app: &AppHandle, width: u32, height: u32) {
        let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) else {
            return;
        };
        if win.is_maximized().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) {
            return;
        }
        let new_ratio = compute_ratio(width, height, width >= height);
        let (should_resize, stage_w, stage_h) = {
            let mut st = lock_runtime();
            let changed = st
                .last_ratio
                .is_none_or(|prev| (prev - new_ratio).abs() > 0.08);
            if !changed {
                return;
            }
            st.last_ratio = Some(new_ratio);
            if let Some(ref mut s) = st.session {
                s.width = width;
                s.height = height;
                s.landscape_video = width >= height;
            }
            let sw = st.session.as_ref().and_then(|s| s.stage_width);
            let sh = st.session.as_ref().and_then(|s| s.stage_height);
            (true, sw, sh)
        };
        if !should_resize {
            return;
        }
        let area = win
            .current_monitor()
            .ok()
            .flatten()
            .and_then(|m| work_area_from_monitor(&m))
            .unwrap_or_else(|| main_work_area(app));
        let (target_w, target_h, _) =
            compute_target_size(width, height, width >= height, stage_w, stage_h, area);
        let _ = win.set_size(Size::Logical(LogicalSize::new(target_w, target_h)));
    }

    pub async fn resize_for_video(app: AppHandle, width: u32, height: u32) -> Result<(), String> {
        if width == 0 || height == 0 {
            return Ok(());
        }
        let _op = WINDOW_OP_LOCK.lock().await;
        let _ = tokio::task::spawn_blocking(move || {
            resize_for_video_blocking(&app, width, height);
        })
        .await;
        Ok(())
    }

    pub async fn open_download(app: AppHandle, payload: Value) -> Result<(), String> {
        let _ = app.emit("hg:ext-player-open-download", &payload);
        let _ = tokio::task::spawn_blocking(move || {
            focus_main(&app);
        })
        .await;
        Ok(())
    }

    pub async fn report_history(app: AppHandle, payload: Value) -> Result<(), String> {
        let _ = app.emit("hg:ext-player-history", &payload);
        Ok(())
    }

    pub fn close_if_open(app: &AppHandle) {
        {
            let mut st = lock_runtime();
            st.suppressed_destroy_gen = st.active_gen;
            st.session = None;
            st.live = None;
        }
        if let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) {
            let _ = win.destroy();
        }
    }
}

#[cfg(not(all(desktop, not(target_env = "ohos"))))]
mod imp {
    use super::{ExtPlayerLiveState, ExtPlayerSessionPayload, ExtPlayerStateSync};
    use serde_json::Value;
    use tauri::AppHandle;

    pub async fn open(_app: AppHandle, _payload: ExtPlayerSessionPayload) -> Result<(), String> {
        Err(crate::i18n_err::key("error.extPlayerUnavailable"))
    }

    pub async fn get_session() -> Result<Option<ExtPlayerSessionPayload>, String> {
        Ok(None)
    }

    pub async fn sync_state(_app: AppHandle, _state: ExtPlayerStateSync) -> Result<(), String> {
        Ok(())
    }

    pub async fn handback(
        _app: AppHandle,
        _state: ExtPlayerStateSync,
    ) -> Result<ExtPlayerLiveState, String> {
        Err(crate::i18n_err::key("error.extPlayerUnavailable"))
    }

    pub async fn close(_app: AppHandle) -> Result<Option<ExtPlayerLiveState>, String> {
        Ok(None)
    }

    pub async fn resize_for_video(_app: AppHandle, _width: u32, _height: u32) -> Result<(), String> {
        Ok(())
    }

    pub async fn open_download(_app: AppHandle, _payload: Value) -> Result<(), String> {
        Ok(())
    }

    pub async fn report_history(_app: AppHandle, _payload: Value) -> Result<(), String> {
        Ok(())
    }

    pub fn close_if_open(_app: &AppHandle) {}
}

pub fn close_if_open(app: &AppHandle) {
    imp::close_if_open(app);
}

#[tauri::command]
pub async fn ext_player_open(
    app: AppHandle,
    payload: ExtPlayerSessionPayload,
) -> Result<(), String> {
    imp::open(app, payload).await
}

#[tauri::command]
pub async fn ext_player_get_session() -> Result<Option<ExtPlayerSessionPayload>, String> {
    imp::get_session().await
}

#[tauri::command]
pub async fn ext_player_sync_state(
    app: AppHandle,
    state: ExtPlayerStateSync,
) -> Result<(), String> {
    imp::sync_state(app, state).await
}

#[tauri::command]
pub async fn ext_player_handback(
    app: AppHandle,
    state: ExtPlayerStateSync,
) -> Result<ExtPlayerLiveState, String> {
    imp::handback(app, state).await
}

#[tauri::command]
pub async fn ext_player_close(
    app: AppHandle,
    handback: bool,
) -> Result<Option<ExtPlayerLiveState>, String> {
    let _ = handback;
    imp::close(app).await
}

#[tauri::command]
pub async fn ext_player_resize_for_video(
    app: AppHandle,
    width: u32,
    height: u32,
) -> Result<(), String> {
    imp::resize_for_video(app, width, height).await
}

#[tauri::command]
pub async fn ext_player_open_download(app: AppHandle, payload: Value) -> Result<(), String> {
    imp::open_download(app, payload).await
}

#[tauri::command]
pub async fn ext_player_report_history(app: AppHandle, payload: Value) -> Result<(), String> {
    imp::report_history(app, payload).await
}
