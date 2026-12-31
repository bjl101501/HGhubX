//! Independent desktop playback window controller (`ext-player`).
//!
//! Creates a top-level borderless Tauri `WebviewWindow` that shares `"main"`'s
//! origin, `localStorage`, and media protocol routes without being clipped or
//! confined inside the main application frame. Supports proportional aspect-ratio
//! resizing and persistent remembered geometry per orientation. On mobile / OHOS
//! targets, all Tauri commands compile cleanly as no-op stubs.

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
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub desc: Option<String>,
    #[serde(default)]
    pub score: Option<f64>,
    pub cover_url: Option<String>,
    pub ep: u32,
    pub episodes: Vec<Value>,
    pub raw_play_url: String,
    pub play_url: String,
    #[serde(default)]
    pub main_url: Option<String>,
    pub hevc_url: Option<String>,
    #[serde(default)]
    pub qualities: Vec<Value>,
    #[serde(default)]
    pub selected_quality_id: Option<String>,
    #[serde(default)]
    pub prefer_hevc: bool,
    pub quality_label: Option<String>,
    #[serde(default = "default_true")]
    pub swipe_ep: bool,
    #[serde(default = "default_true")]
    pub can_lines: bool,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub source_rev: String,
    #[serde(default)]
    pub can_danmaku: bool,
    #[serde(default)]
    pub liked: bool,
    #[serde(default)]
    pub collected: bool,
    #[serde(default)]
    pub like_count: i64,
    #[serde(default)]
    pub collect_count: i64,
    #[serde(default)]
    pub can_episodes: bool,
    #[serde(default)]
    pub can_comments: bool,
    #[serde(default)]
    pub can_search: bool,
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
    #[serde(default)]
    pub origin_bucket: String,
    pub origin_stack_len: usize,
    pub origin_kind: String,
    pub line_epoch: u64,
    pub always_on_top: bool,
    #[serde(default)]
    pub open_seq: u64,
    #[serde(default)]
    pub feed_video_ids: Vec<i64>,
    #[serde(default)]
    pub defer_reveal: bool,
    #[serde(default)]
    pub host_hydrating: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtPlayerHydrateMediaPayload {
    pub video_id: i64,
    pub ep: u32,
    pub line_epoch: u64,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub window_title: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub desc: Option<String>,
    #[serde(default)]
    pub score: Option<f64>,
    #[serde(default)]
    pub cover_url: Option<String>,
    #[serde(default)]
    pub episodes: Option<Vec<Value>>,
    #[serde(default)]
    pub raw_play_url: Option<String>,
    #[serde(default)]
    pub play_url: Option<String>,
    #[serde(default)]
    pub main_url: Option<String>,
    #[serde(default)]
    pub hevc_url: Option<String>,
    #[serde(default)]
    pub qualities: Option<Vec<Value>>,
    #[serde(default)]
    pub danmaku: Option<Value>,
    #[serde(default)]
    pub liked: Option<bool>,
    #[serde(default)]
    pub collected: Option<bool>,
    #[serde(default)]
    pub like_count: Option<i64>,
    #[serde(default)]
    pub collect_count: Option<i64>,
    #[serde(default)]
    pub failed_error: Option<String>,
}

fn default_true() -> bool {
    true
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
    #[serde(default)]
    pub origin_bucket: String,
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
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub origin_kind: Option<String>,
    #[serde(default)]
    pub origin_bucket: Option<String>,
    #[serde(default)]
    pub reveal: bool,
}

#[cfg(all(desktop, not(target_env = "ohos")))]
mod imp {
    use super::{
        ExtPlayerHydrateMediaPayload, ExtPlayerLiveState, ExtPlayerSessionPayload,
        ExtPlayerStateSync, EXT_PLAYER_LABEL,
    };
    use once_cell::sync::Lazy;
    use serde::{Deserialize, Serialize};
    use serde_json::Value;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use tauri::window::Color;
    use tauri::{
        AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Monitor, PhysicalPosition,
        Position, Size, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
    };

    const GEOMETRY_FILE_NAME: &str = "ext_player_state.json";
    const MAIN_GEOMETRY_FILE_NAME: &str = "ext_main_window_state.json";
    const MAIN_MIN_LOGICAL_W: f64 = 900.0;
    const MAIN_MIN_LOGICAL_H: f64 = 620.0;
    const PROGRAMMATIC_SETTLE_MS: u64 = 380;
    const DEFERRED_REVEAL_FALLBACK_MS: u64 = 650;

    #[derive(Clone, Debug, Default, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct MainWindowGeometry {
        width: f64,
        height: f64,
        #[serde(default)]
        maximized: bool,
    }

    #[derive(Default)]
    struct MainWindowGeoRuntime {
        geo: Option<MainWindowGeometry>,
        dirty: bool,
        save_seq: u64,
        grace_until: Option<std::time::Instant>,
    }

    static MAIN_GEO_RUNTIME: Lazy<Mutex<MainWindowGeoRuntime>> =
        Lazy::new(|| Mutex::new(MainWindowGeoRuntime::default()));

    fn main_geometry_file_path(app: &AppHandle) -> Option<PathBuf> {
        app.path()
            .app_data_dir()
            .ok()
            .map(|dir| dir.join(MAIN_GEOMETRY_FILE_NAME))
    }

    fn write_main_geometry_sync(path: &PathBuf, geo: &MainWindowGeometry) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string(geo) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, &json).is_ok() {
                if std::fs::rename(&tmp, path).is_err() {
                    let _ = std::fs::write(path, &json);
                    let _ = std::fs::remove_file(&tmp);
                }
            }
        }
    }

    fn flush_main_geometry_sync(app: &AppHandle) {
        let Some(path) = main_geometry_file_path(app) else {
            return;
        };
        let to_save = {
            let mut st = MAIN_GEO_RUNTIME.lock().unwrap_or_else(|e| e.into_inner());
            if !st.dirty {
                None
            } else {
                st.dirty = false;
                st.geo.clone()
            }
        };
        if let Some(geo) = to_save {
            write_main_geometry_sync(&path, &geo);
        }
    }

    fn schedule_main_geometry_save(app: AppHandle, seq: u64) {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(320)).await;
            let to_save = {
                let mut st = MAIN_GEO_RUNTIME.lock().unwrap_or_else(|e| e.into_inner());
                if st.save_seq != seq || !st.dirty {
                    None
                } else {
                    st.dirty = false;
                    st.geo.clone()
                }
            };
            if let (Some(path), Some(geo)) = (main_geometry_file_path(&app), to_save) {
                let _ = tokio::task::spawn_blocking(move || {
                    write_main_geometry_sync(&path, &geo);
                })
                .await;
            }
        });
    }

    fn capture_main_window_geometry(app: &AppHandle) {
        let Some(win) = app.get_window("main") else {
            return;
        };
        if win.is_minimized().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) {
            return;
        }
        let is_max = win.is_maximized().unwrap_or(false);
        let save_seq = {
            let mut st = MAIN_GEO_RUNTIME.lock().unwrap_or_else(|e| e.into_inner());
            if st
                .grace_until
                .is_some_and(|until| std::time::Instant::now() < until)
            {
                return;
            }
            if is_max {
                let entry = st.geo.get_or_insert_with(|| MainWindowGeometry {
                    width: 1200.0,
                    height: 780.0,
                    maximized: true,
                });
                if !entry.maximized {
                    entry.maximized = true;
                    st.dirty = true;
                    st.save_seq = st.save_seq.wrapping_add(1);
                    Some(st.save_seq)
                } else {
                    None
                }
            } else {
                let Ok(inner) = win.inner_size() else {
                    return;
                };
                let scale = win
                    .scale_factor()
                    .ok()
                    .filter(|s| s.is_finite() && *s > 0.0)
                    .unwrap_or(1.0);
                let lw = ((inner.width as f64) / scale).round();
                let lh = ((inner.height as f64) / scale).round();
                // Ignore Portrait Dock / Mini PiP / degenerate sizes below normal main window min bounds.
                if !lw.is_finite()
                    || !lh.is_finite()
                    || lw < MAIN_MIN_LOGICAL_W - 20.0
                    || lh < MAIN_MIN_LOGICAL_H - 20.0
                {
                    return;
                }
                let next = MainWindowGeometry {
                    width: lw.max(MAIN_MIN_LOGICAL_W),
                    height: lh.max(MAIN_MIN_LOGICAL_H),
                    maximized: false,
                };
                let changed = st.geo.as_ref().is_none_or(|cur| {
                    (cur.width - next.width).abs() >= 1.0
                        || (cur.height - next.height).abs() >= 1.0
                        || cur.maximized != next.maximized
                });
                if changed {
                    st.geo = Some(next);
                    st.dirty = true;
                    st.save_seq = st.save_seq.wrapping_add(1);
                    Some(st.save_seq)
                } else {
                    None
                }
            }
        };
        if let Some(seq) = save_seq {
            schedule_main_geometry_save(app.clone(), seq);
        }
    }

    pub fn restore_and_track_main_window(app: &AppHandle) {
        let Some(win) = app.get_window("main") else {
            return;
        };
        let loaded = main_geometry_file_path(app)
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|raw| serde_json::from_str::<MainWindowGeometry>(&raw).ok())
            .filter(|g| {
                g.width.is_finite()
                    && g.height.is_finite()
                    && g.width >= MAIN_MIN_LOGICAL_W
                    && g.height >= MAIN_MIN_LOGICAL_H
            });

        if let Some(saved) = loaded {
            let area = main_work_area(app);
            let w = saved
                .width
                .clamp(MAIN_MIN_LOGICAL_W, area.width.max(MAIN_MIN_LOGICAL_W))
                .round();
            let h = saved
                .height
                .clamp(MAIN_MIN_LOGICAL_H, area.height.max(MAIN_MIN_LOGICAL_H))
                .round();
            {
                let mut st = MAIN_GEO_RUNTIME.lock().unwrap_or_else(|e| e.into_inner());
                st.geo = Some(MainWindowGeometry {
                    width: w,
                    height: h,
                    maximized: saved.maximized,
                });
                st.dirty = false;
                st.grace_until = Some(
                    std::time::Instant::now() + std::time::Duration::from_millis(650),
                );
            }
            let _ = win.set_size(Size::Logical(LogicalSize::new(w, h)));
            let _ = win.center();
            if saved.maximized {
                let _ = win.maximize();
            }
        }

        let app_ev = app.clone();
        win.on_window_event(move |event| match event {
            WindowEvent::Resized(_) => {
                capture_main_window_geometry(&app_ev);
            }
            WindowEvent::CloseRequested { .. } => {
                capture_main_window_geometry(&app_ev);
                flush_main_geometry_sync(&app_ev);
            }
            _ => {}
        });
    }

    #[derive(Clone, Debug, Default, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PersistedGeometry {
        #[serde(default)]
        landscape_w: Option<f64>,
        #[serde(default)]
        portrait_h: Option<f64>,
        #[serde(default)]
        square_w: Option<f64>,
        #[serde(default)]
        last_pos_x: Option<i32>,
        #[serde(default)]
        last_pos_y: Option<i32>,
        #[serde(default)]
        last_center_x: Option<i32>,
        #[serde(default)]
        last_center_y: Option<i32>,
        #[serde(default)]
        last_x_ratio: Option<f64>,
        #[serde(default)]
        last_y_ratio: Option<f64>,
    }

    #[derive(Default)]
    struct ExtPlayerRuntime {
        session: Option<ExtPlayerSessionPayload>,
        live: Option<ExtPlayerLiveState>,
        active_gen: u64,
        suppressed_destroy_gen: u64,
        open_seq: u64,
        last_pos: Option<PhysicalPosition<i32>>,
        anchor_center: Option<PhysicalPosition<i32>>,
        last_ratio: Option<f64>,
        pending_reveal: bool,
        pending_focus: bool,
        pending_reveal_seq: u64,
        geometry: PersistedGeometry,
        geometry_loaded: bool,
        settle_until: Option<std::time::Instant>,
        #[cfg(not(target_os = "windows"))]
        resize_debounce_seq: u64,
        #[cfg(not(target_os = "windows"))]
        ignore_resize_once: bool,
    }

    static RUNTIME: Lazy<Mutex<ExtPlayerRuntime>> =
        Lazy::new(|| Mutex::new(ExtPlayerRuntime::default()));
    static WINDOW_OP_LOCK: Lazy<tokio::sync::Mutex<()>> =
        Lazy::new(|| tokio::sync::Mutex::new(()));
    static ACTIVE_RATIO_BITS: AtomicU64 = AtomicU64::new((16.0_f64 / 9.0_f64).to_bits());

    #[derive(Clone, Copy)]
    struct WorkArea {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        scale: f64,
        phys_x: i32,
        phys_y: i32,
        phys_w: i32,
        phys_h: i32,
    }

    impl WorkArea {
        fn contains_phys_point(&self, px: i32, py: i32) -> bool {
            px >= self.phys_x
                && px <= self.phys_x.saturating_add(self.phys_w)
                && py >= self.phys_y
                && py <= self.phys_y.saturating_add(self.phys_h)
        }

        fn clamp_logical_pos(&self, raw_x: f64, raw_y: f64, win_w: f64, win_h: f64) -> (f64, f64) {
            let max_x = (self.x + self.width - win_w).max(self.x);
            let max_y = (self.y + self.height - win_h).max(self.y);
            (
                raw_x.clamp(self.x, max_x).round(),
                raw_y.clamp(self.y, max_y).round(),
            )
        }

        fn centered_logical_pos(
            &self,
            cx_logical: f64,
            cy_logical: f64,
            win_w: f64,
            win_h: f64,
        ) -> (f64, f64) {
            self.clamp_logical_pos(
                cx_logical - win_w * 0.5,
                cy_logical - win_h * 0.5,
                win_w,
                win_h,
            )
        }
    }

    fn lock_runtime() -> std::sync::MutexGuard<'static, ExtPlayerRuntime> {
        RUNTIME.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn arm_settle_grace(st: &mut ExtPlayerRuntime) {
        st.settle_until =
            Some(std::time::Instant::now() + std::time::Duration::from_millis(PROGRAMMATIC_SETTLE_MS));
    }

    fn in_settle_grace(st: &ExtPlayerRuntime) -> bool {
        st.settle_until
            .is_some_and(|until| std::time::Instant::now() < until)
    }

    fn compute_position_ratios(
        app: &AppHandle,
        outer_pos: PhysicalPosition<i32>,
        logical_size: Option<(f64, f64)>,
    ) -> Option<(f64, f64)> {
        let (win_w, win_h) = logical_size?;
        if !win_w.is_finite() || !win_h.is_finite() || win_w < 240.0 || win_h < 180.0 {
            return None;
        }
        let monitors = app.available_monitors().ok()?;
        let mut chosen: Option<WorkArea> = None;
        for m in &monitors {
            let Some(area) = work_area_from_monitor(m) else {
                continue;
            };
            let lx = (outer_pos.x as f64) / area.scale;
            let ly = (outer_pos.y as f64) / area.scale;
            let cx = lx + win_w * 0.5;
            let cy = ly + win_h * 0.5;
            if cx >= area.x
                && cx <= area.x + area.width
                && cy >= area.y
                && cy <= area.y + area.height
            {
                chosen = Some(area);
                break;
            }
        }
        let area = chosen?;
        let lx = (outer_pos.x as f64) / area.scale;
        let ly = (outer_pos.y as f64) / area.scale;
        let span_x = area.width - win_w;
        let span_y = area.height - win_h;
        let rx = if span_x.is_finite() && span_x > 1.0 {
            ((((lx - area.x) / span_x).clamp(0.0, 1.0)) * 10000.0).round() / 10000.0
        } else {
            0.5
        };
        let ry = if span_y.is_finite() && span_y > 1.0 {
            ((((ly - area.y) / span_y).clamp(0.0, 1.0)) * 10000.0).round() / 10000.0
        } else {
            0.5
        };
        Some((rx, ry))
    }

    fn geometry_file_path(app: &AppHandle) -> Option<PathBuf> {
        app.path()
            .app_data_dir()
            .ok()
            .map(|dir| dir.join(GEOMETRY_FILE_NAME))
    }

    fn ensure_geometry_loaded(app: &AppHandle) {
        {
            let st = lock_runtime();
            if st.geometry_loaded {
                return;
            }
        }
        let loaded = geometry_file_path(app)
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|raw| serde_json::from_str::<PersistedGeometry>(&raw).ok());
        let mut st = lock_runtime();
        if !st.geometry_loaded {
            if let Some(geo) = loaded {
                if st.last_pos.is_none() {
                    if let (Some(x), Some(y)) = (geo.last_pos_x, geo.last_pos_y) {
                        if x > -10000 && y > -10000 {
                            st.last_pos = Some(PhysicalPosition::new(x, y));
                        }
                    }
                }
                if st.anchor_center.is_none() {
                    if let (Some(cx), Some(cy)) = (geo.last_center_x, geo.last_center_y) {
                        if cx > -10000 && cy > -10000 {
                            st.anchor_center = Some(PhysicalPosition::new(cx, cy));
                        }
                    }
                }
                st.geometry = geo;
            }
            st.geometry_loaded = true;
        }
    }

    fn persist_geometry_async(app: &AppHandle, geo: PersistedGeometry) {
        let Some(path) = geometry_file_path(app) else {
            return;
        };
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Ok(json) = serde_json::to_string(&geo) {
                let tmp = path.with_extension("json.tmp");
                if std::fs::write(&tmp, json).is_ok() {
                    let _ = std::fs::rename(&tmp, &path);
                }
            }
        });
    }

    fn record_user_geometry(
        app: &AppHandle,
        my_gen: u64,
        logical_size: Option<(f64, f64)>,
        outer_pos: Option<PhysicalPosition<i32>>,
        outer_center: Option<PhysicalPosition<i32>>,
    ) {
        let pos_ratios = outer_pos.and_then(|p| compute_position_ratios(app, p, logical_size));
        let snapshot = {
            let mut st = lock_runtime();
            if st.active_gen != my_gen || in_settle_grace(&st) {
                return;
            }
            let mut changed = false;
            if let Some((lw, lh)) = logical_size {
                if lw.is_finite() && lh.is_finite() && lw >= 240.0 && lh >= 180.0 {
                    let ratio = st.last_ratio.unwrap_or_else(|| (lw / lh).clamp(0.42, 2.34));
                    if ratio >= 1.05 && lw > lh {
                        let w = lw.round();
                        if st.geometry.landscape_w != Some(w) {
                            st.geometry.landscape_w = Some(w);
                            changed = true;
                        }
                    } else if ratio <= 0.95 && lh > lw {
                        let h = lh.round();
                        if st.geometry.portrait_h != Some(h) {
                            st.geometry.portrait_h = Some(h);
                            changed = true;
                        }
                    } else if (0.95..1.05).contains(&ratio) {
                        let w = lw.round();
                        if st.geometry.square_w != Some(w) {
                            st.geometry.square_w = Some(w);
                            changed = true;
                        }
                    }
                }
            }
            if let Some(pos) = outer_pos {
                if pos.x > -10000 && pos.y > -10000 {
                    st.last_pos = Some(pos);
                    if st.geometry.last_pos_x != Some(pos.x)
                        || st.geometry.last_pos_y != Some(pos.y)
                    {
                        st.geometry.last_pos_x = Some(pos.x);
                        st.geometry.last_pos_y = Some(pos.y);
                        changed = true;
                    }
                    if let Some((rx, ry)) = pos_ratios {
                        if st.geometry.last_x_ratio != Some(rx)
                            || st.geometry.last_y_ratio != Some(ry)
                        {
                            st.geometry.last_x_ratio = Some(rx);
                            st.geometry.last_y_ratio = Some(ry);
                            changed = true;
                        }
                    }
                }
            }
            if let Some(center) = outer_center {
                if center.x > -10000 && center.y > -10000 {
                    st.anchor_center = Some(center);
                    if st.geometry.last_center_x != Some(center.x)
                        || st.geometry.last_center_y != Some(center.y)
                    {
                        st.geometry.last_center_x = Some(center.x);
                        st.geometry.last_center_y = Some(center.y);
                        changed = true;
                    }
                }
            }
            changed.then(|| st.geometry.clone())
        };
        if let Some(geo) = snapshot {
            persist_geometry_async(app, geo);
        }
    }

    #[allow(clippy::too_many_arguments)]
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    fn enforce_aspect_bounds(
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
        edge: usize,
        ratio: f64,
        nc_w: i32,
        nc_h: i32,
        min_cw: i32,
        min_ch: i32,
    ) -> (i32, i32, i32, i32) {
        let r = ratio.clamp(9.0 / 21.0, 21.0 / 9.0);
        let cur_cw = (right - left - nc_w).max(1) as f64;
        let cur_ch = (bottom - top - nc_h).max(1) as f64;

        let (mut cw, mut ch) = match edge {
            1 | 2 => (cur_cw, cur_cw / r),
            3 | 6 => (cur_ch * r, cur_ch),
            _ => {
                // Orthogonal projection of (cur_cw, cur_ch) onto aspect ray (t * r, t).
                let t = (cur_cw * r + cur_ch) / (r * r + 1.0);
                (t * r, t)
            }
        };

        let min_w = min_cw.max(1) as f64;
        let min_h = min_ch.max(1) as f64;
        if cw < min_w {
            cw = min_w;
            ch = cw / r;
        }
        if ch < min_h {
            ch = min_h;
            cw = ch * r;
        }

        let new_w = (cw.round() as i32).max(min_cw) + nc_w;
        let new_h = (ch.round() as i32).max(min_ch) + nc_h;

        match edge {
            1 => (right - new_w, top, right, top + new_h),
            2 => (left, top, left + new_w, top + new_h),
            3 => (left, bottom - new_h, left + new_w, bottom),
            4 => (right - new_w, bottom - new_h, right, bottom),
            5 => (left, bottom - new_h, left + new_w, bottom),
            6 => (left, top, left + new_w, top + new_h),
            7 => (right - new_w, top, right, top + new_h),
            _ => (left, top, left + new_w, top + new_h),
        }
    }

    #[cfg(target_os = "windows")]
    mod win_aspect {
        use super::{enforce_aspect_bounds, record_user_geometry, ACTIVE_RATIO_BITS};
        use std::cell::Cell;
        use std::sync::atomic::{AtomicU64, Ordering};
        use tauri::{AppHandle, PhysicalPosition, WebviewWindow};
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Controller, ICoreWebView2_19,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        };
        use windows_core::{w, Interface};
        use windows::Win32::{
            Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
            Graphics::Gdi::{
                RedrawWindow, ScreenToClient, RDW_ALLCHILDREN, RDW_INVALIDATE, RDW_UPDATENOW,
            },
            UI::{
                Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
                WindowsAndMessaging::{
                    GetClientRect, GetParent, GetWindowRect, IsIconic, IsZoomed, SetWindowPos,
                    NCCALCSIZE_PARAMS, SIZE_MINIMIZED, SWP_FRAMECHANGED, SWP_NOACTIVATE,
                    SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER, WINDOWPOS,
                    WM_DPICHANGED, WM_EXITSIZEMOVE, WM_MOVE, WM_MOVING, WM_NCCALCSIZE,
                    WM_NCDESTROY, WM_SIZE, WM_WINDOWPOSCHANGED,
                },
            },
        };

        const EXT_PLAYER_SUBCLASS_ID: usize = 0x4847_4550;
        const WM_SIZING: u32 = 0x0214;

        struct ExtPlayerSubclassState {
            app: AppHandle,
            my_gen: u64,
            wv_hwnd: HWND,
            controller: ICoreWebView2Controller,
            scale_bits: AtomicU64,
            syncing: Cell<bool>,
        }

        unsafe fn sync_bounds(parent_hwnd: HWND, state: &ExtPlayerSubclassState, force: bool) {
            if state.syncing.replace(true) {
                return;
            }
            if !parent_hwnd.is_invalid()
                && !state.wv_hwnd.is_invalid()
                && !IsIconic(parent_hwnd).as_bool()
            {
                let mut client = RECT::default();
                if GetClientRect(parent_hwnd, &mut client).is_ok() {
                    let width = client.right - client.left;
                    let height = client.bottom - client.top;
                    if width > 0 && height > 0 {
                        let mut need_pos = force;
                        if !need_pos {
                            let mut wv_rect = RECT::default();
                            if GetWindowRect(state.wv_hwnd, &mut wv_rect).is_ok() {
                                let mut tl = POINT {
                                    x: wv_rect.left,
                                    y: wv_rect.top,
                                };
                                let mapped = ScreenToClient(parent_hwnd, &mut tl).as_bool();
                                let cw = wv_rect.right - wv_rect.left;
                                let ch = wv_rect.bottom - wv_rect.top;
                                if !mapped || tl.x != 0 || tl.y != 0 || cw != width || ch != height
                                {
                                    need_pos = true;
                                }
                            } else {
                                need_pos = true;
                            }
                        }
                        if need_pos {
                            let _ = SetWindowPos(
                                state.wv_hwnd,
                                None,
                                0,
                                0,
                                width,
                                height,
                                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
                            );
                        }
                        let mut ctrl_bounds = RECT::default();
                        let ctrl_dirty = force
                            || need_pos
                            || state.controller.Bounds(&mut ctrl_bounds).is_err()
                            || ctrl_bounds.left != 0
                            || ctrl_bounds.top != 0
                            || ctrl_bounds.right != width
                            || ctrl_bounds.bottom != height;
                        if ctrl_dirty {
                            let _ = state.controller.SetBounds(RECT {
                                left: 0,
                                top: 0,
                                right: width,
                                bottom: height,
                            });
                            let _ = state.controller.NotifyParentWindowPositionChanged();
                            let _ = RedrawWindow(
                                Some(state.wv_hwnd),
                                None,
                                None,
                                RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW,
                            );
                        }
                    }
                }
            }
            state.syncing.set(false);
        }

        unsafe extern "system" fn subclass_proc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
            _uid: usize,
            ref_data: usize,
        ) -> LRESULT {
            if ref_data == 0 {
                return DefSubclassProc(hwnd, msg, wparam, lparam);
            }
            match msg {
                WM_NCDESTROY => {
                    let _ = RemoveWindowSubclass(hwnd, Some(subclass_proc), EXT_PLAYER_SUBCLASS_ID);
                    drop(Box::from_raw(ref_data as *mut ExtPlayerSubclassState));
                    DefSubclassProc(hwnd, msg, wparam, lparam)
                }

                WM_NCCALCSIZE => {
                    let proposed = if lparam.0 != 0 {
                        Some(if wparam.0 == 0 {
                            *(lparam.0 as *const RECT)
                        } else {
                            (*(lparam.0 as *const NCCALCSIZE_PARAMS)).rgrc[0]
                        })
                    } else {
                        None
                    };
                    let res = DefSubclassProc(hwnd, msg, wparam, lparam);
                    if res.0 == 0 {
                        if let Some(prop) = proposed {
                            if prop.right > prop.left && prop.bottom > prop.top {
                                let target = if wparam.0 == 0 {
                                    &mut *(lparam.0 as *mut RECT)
                                } else {
                                    &mut (*(lparam.0 as *mut NCCALCSIZE_PARAMS)).rgrc[0]
                                };
                                let clamped = RECT {
                                    left: target.left.max(prop.left),
                                    top: target.top.max(prop.top),
                                    right: target.right.min(prop.right),
                                    bottom: target.bottom.min(prop.bottom),
                                };
                                if clamped.right > clamped.left && clamped.bottom > clamped.top {
                                    *target = clamped;
                                }
                            }
                        }
                    }
                    res
                }

                WM_SIZING => {
                    if lparam.0 != 0 && !IsZoomed(hwnd).as_bool() && !IsIconic(hwnd).as_bool() {
                        let ratio = f64::from_bits(ACTIVE_RATIO_BITS.load(Ordering::Acquire));
                        if ratio.is_finite() && ratio > 0.1 {
                            let state = &*(ref_data as *const ExtPlayerSubclassState);
                            let scale = f64::from_bits(state.scale_bits.load(Ordering::Acquire))
                                .clamp(0.5, 4.0);
                            let mut cur_win = RECT::default();
                            let mut cur_cli = RECT::default();
                            let (nc_w, nc_h) = if GetWindowRect(hwnd, &mut cur_win).is_ok()
                                && GetClientRect(hwnd, &mut cur_cli).is_ok()
                            {
                                (
                                    ((cur_win.right - cur_win.left)
                                        - (cur_cli.right - cur_cli.left))
                                        .max(0),
                                    ((cur_win.bottom - cur_win.top)
                                        - (cur_cli.bottom - cur_cli.top))
                                        .max(0),
                                )
                            } else {
                                (0, 0)
                            };
                            let min_cw = (380.0 * scale).round() as i32;
                            let min_ch = (220.0 * scale).round() as i32;
                            let rect = &mut *(lparam.0 as *mut RECT);
                            let (nl, nt, nr, nb) = enforce_aspect_bounds(
                                rect.left,
                                rect.top,
                                rect.right,
                                rect.bottom,
                                wparam.0,
                                ratio,
                                nc_w,
                                nc_h,
                                min_cw,
                                min_ch,
                            );
                            rect.left = nl;
                            rect.top = nt;
                            rect.right = nr;
                            rect.bottom = nb;
                            return LRESULT(1);
                        }
                    }
                    DefSubclassProc(hwnd, msg, wparam, lparam)
                }

                WM_SIZE => {
                    let res = DefSubclassProc(hwnd, msg, wparam, lparam);
                    if wparam.0 != SIZE_MINIMIZED as usize {
                        let state = &*(ref_data as *const ExtPlayerSubclassState);
                        sync_bounds(hwnd, state, false);
                    }
                    res
                }

                WM_WINDOWPOSCHANGED => {
                    let flags = if lparam.0 != 0 {
                        Some((*(lparam.0 as *const WINDOWPOS)).flags)
                    } else {
                        None
                    };
                    let res = DefSubclassProc(hwnd, msg, wparam, lparam);
                    let state = &*(ref_data as *const ExtPlayerSubclassState);
                    if flags.is_none_or(|f| (f & SWP_NOSIZE).0 == 0 || (f & SWP_FRAMECHANGED).0 != 0)
                    {
                        sync_bounds(hwnd, state, false);
                    } else if flags.is_some_and(|f| (f & SWP_NOMOVE).0 == 0) {
                        let _ = state.controller.NotifyParentWindowPositionChanged();
                    }
                    res
                }

                WM_EXITSIZEMOVE => {
                    let res = DefSubclassProc(hwnd, msg, wparam, lparam);
                    let state = &*(ref_data as *const ExtPlayerSubclassState);
                    sync_bounds(hwnd, state, true);
                    if !IsZoomed(hwnd).as_bool() && !IsIconic(hwnd).as_bool() {
                        let mut cli = RECT::default();
                        let mut wr = RECT::default();
                        let scale = f64::from_bits(state.scale_bits.load(Ordering::Acquire))
                            .clamp(0.5, 4.0);
                        let logical_size = if GetClientRect(hwnd, &mut cli).is_ok() {
                            let cw = (cli.right - cli.left) as f64 / scale;
                            let ch = (cli.bottom - cli.top) as f64 / scale;
                            (cw >= 360.0 && ch >= 200.0).then_some((cw, ch))
                        } else {
                            None
                        };
                        let (outer_pos, outer_center) = if GetWindowRect(hwnd, &mut wr).is_ok() {
                            (
                                Some(PhysicalPosition::new(wr.left, wr.top)),
                                Some(PhysicalPosition::new(
                                    (wr.left + wr.right) / 2,
                                    (wr.top + wr.bottom) / 2,
                                )),
                            )
                        } else {
                            (None, None)
                        };
                        record_user_geometry(
                            &state.app,
                            state.my_gen,
                            logical_size,
                            outer_pos,
                            outer_center,
                        );
                    }
                    res
                }

                WM_DPICHANGED => {
                    let state = &*(ref_data as *const ExtPlayerSubclassState);
                    let dpi = (wparam.0 & 0xFFFF) as f64;
                    if dpi >= 48.0 {
                        state
                            .scale_bits
                            .store((dpi / 96.0).clamp(0.5, 4.0).to_bits(), Ordering::Release);
                    }
                    let res = DefSubclassProc(hwnd, msg, wparam, lparam);
                    sync_bounds(hwnd, state, true);
                    res
                }

                WM_MOVE | WM_MOVING => {
                    let res = DefSubclassProc(hwnd, msg, wparam, lparam);
                    let state = &*(ref_data as *const ExtPlayerSubclassState);
                    let _ = state.controller.NotifyParentWindowPositionChanged();
                    res
                }

                _ => DefSubclassProc(hwnd, msg, wparam, lparam),
            }
        }

        pub fn set_bounds_atomic(
            win: &WebviewWindow,
            anchor_center_phys: (f64, f64),
            client_phys_size: (i32, i32),
            area_phys: (i32, i32, i32, i32),
        ) -> bool {
            let (anchor_cx, anchor_cy) = anchor_center_phys;
            let (client_phys_w, client_phys_h) = client_phys_size;
            let (area_phys_x, area_phys_y, area_phys_w, area_phys_h) = area_phys;
            let (tx, rx) = std::sync::mpsc::sync_channel::<bool>(1);
            let dispatched = win
                .with_webview(move |platform| unsafe {
                    let mut ok = false;
                    let controller = platform.controller();
                    let mut wv_hwnd = HWND::default();
                    if controller.ParentWindow(&mut wv_hwnd).is_ok() && !wv_hwnd.is_invalid() {
                        if let Ok(parent_hwnd) = GetParent(wv_hwnd) {
                            if !parent_hwnd.is_invalid()
                                && !IsIconic(parent_hwnd).as_bool()
                                && !IsZoomed(parent_hwnd).as_bool()
                            {
                                let mut cur_win = RECT::default();
                                let mut cur_cli = RECT::default();
                                let (nc_w, nc_h) = if GetWindowRect(parent_hwnd, &mut cur_win).is_ok()
                                    && GetClientRect(parent_hwnd, &mut cur_cli).is_ok()
                                {
                                    (
                                        ((cur_win.right - cur_win.left) - (cur_cli.right - cur_cli.left))
                                            .max(0),
                                        ((cur_win.bottom - cur_win.top) - (cur_cli.bottom - cur_cli.top))
                                            .max(0),
                                    )
                                } else {
                                    (0, 0)
                                };
                                let outer_w = (client_phys_w + nc_w).min(area_phys_w.max(1)).max(1);
                                let outer_h = (client_phys_h + nc_h).min(area_phys_h.max(1)).max(1);
                                let raw_x = (anchor_cx - (outer_w as f64) * 0.5).round() as i32;
                                let raw_y = (anchor_cy - (outer_h as f64) * 0.5).round() as i32;
                                let max_x = area_phys_x.saturating_add(area_phys_w - outer_w).max(area_phys_x);
                                let max_y = area_phys_y.saturating_add(area_phys_h - outer_h).max(area_phys_y);
                                let px = raw_x.clamp(area_phys_x, max_x);
                                let py = raw_y.clamp(area_phys_y, max_y);
                                {
                                    let mut st = super::lock_runtime();
                                    super::arm_settle_grace(&mut st);
                                }
                                if SetWindowPos(
                                    parent_hwnd,
                                    None,
                                    px,
                                    py,
                                    outer_w,
                                    outer_h,
                                    SWP_NOACTIVATE
                                        | SWP_NOZORDER
                                        | SWP_NOOWNERZORDER
                                        | SWP_FRAMECHANGED,
                                )
                                .is_ok()
                                {
                                    let mut new_cli = RECT::default();
                                    if GetClientRect(parent_hwnd, &mut new_cli).is_ok() {
                                        let cw = (new_cli.right - new_cli.left).max(1);
                                        let ch = (new_cli.bottom - new_cli.top).max(1);
                                        let _ = SetWindowPos(
                                            wv_hwnd,
                                            None,
                                            0,
                                            0,
                                            cw,
                                            ch,
                                            SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
                                        );
                                        let _ = controller.SetBounds(RECT {
                                            left: 0,
                                            top: 0,
                                            right: cw,
                                            bottom: ch,
                                        });
                                        let _ = controller.NotifyParentWindowPositionChanged();
                                        let _ = RedrawWindow(
                                            Some(wv_hwnd),
                                            None,
                                            None,
                                            RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW,
                                        );
                                    }
                                    ok = true;
                                }
                            }
                        }
                    }
                    let _ = tx.send(ok);
                })
                .is_ok();
            if !dispatched {
                return false;
            }
            rx.recv_timeout(std::time::Duration::from_millis(450))
                .unwrap_or(false)
        }

        pub fn install(app: AppHandle, win: &WebviewWindow, my_gen: u64, initial_scale: f64) {
            let scale = if initial_scale.is_finite() && initial_scale > 0.0 {
                initial_scale
            } else {
                1.0
            };
            let _ = win.with_webview(move |platform| unsafe {
                let controller = platform.controller();
                let mut wv_hwnd = HWND::default();
                if controller.ParentWindow(&mut wv_hwnd).is_err() || wv_hwnd.is_invalid() {
                    return;
                }
                let Ok(parent_hwnd) = GetParent(wv_hwnd) else {
                    return;
                };
                if parent_hwnd.is_invalid() {
                    return;
                }
                let ptr = Box::into_raw(Box::new(ExtPlayerSubclassState {
                    app,
                    my_gen,
                    wv_hwnd,
                    controller,
                    scale_bits: AtomicU64::new(scale.to_bits()),
                    syncing: Cell::new(false),
                }));
                if !SetWindowSubclass(
                    parent_hwnd,
                    Some(subclass_proc),
                    EXT_PLAYER_SUBCLASS_ID,
                    ptr as usize,
                )
                .as_bool()
                {
                    drop(Box::from_raw(ptr));
                } else {
                    sync_bounds(parent_hwnd, &*ptr, false);
                }
            });
        }

        pub fn release_webview_memory(win: &WebviewWindow) {
            let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
            let dispatched = win
                .with_webview(move |platform| unsafe {
                    let controller = platform.controller();
                    let _ = controller.SetIsVisible(false);
                    if let Ok(core) = controller.CoreWebView2() {
                        let _ = core.Stop();
                        if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                            let _ = core19.SetMemoryUsageTargetLevel(
                                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                            );
                        }
                        let _ = core.Navigate(w!("about:blank"));
                    }
                    let _ = tx.send(());
                })
                .is_ok();
            if dispatched {
                let _ = rx.recv_timeout(std::time::Duration::from_millis(200));
            }
        }

        pub fn trim_process_working_set() {
            #[link(name = "kernel32")]
            extern "system" {
                fn GetCurrentProcess() -> *mut core::ffi::c_void;
                fn SetProcessWorkingSetSize(
                    hprocess: *mut core::ffi::c_void,
                    dwminimumworkingsetsize: usize,
                    dwmaximumworkingsetsize: usize,
                ) -> i32;
            }
            unsafe {
                let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
            }
        }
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
            phys_x: pos.x,
            phys_y: pos.y,
            phys_w: (size.width.min(i32::MAX as u32)) as i32,
            phys_h: (size.height.min(i32::MAX as u32)) as i32,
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
            phys_x: 0,
            phys_y: 0,
            phys_w: 1440,
            phys_h: 900,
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
        geometry: &PersistedGeometry,
    ) -> (f64, f64, f64) {
        let ratio = compute_ratio(width, height, landscape_video);
        let max_w = (area.width * 0.90).max(480.0);
        let max_h = (area.height * 0.90).max(400.0);

        let (mut w, mut h) = if ratio >= 1.05 {
            let min_w = 420.0_f64.min(max_w);
            let default_min_w = 680.0_f64.min(max_w);
            let base_w = match geometry.landscape_w.filter(|v| v.is_finite() && *v >= 380.0) {
                Some(saved) => saved.clamp(min_w, max_w),
                None => stage_width
                    .filter(|v| v.is_finite() && *v > 200.0)
                    .unwrap_or(area.width * 0.64)
                    .clamp(default_min_w, max_w),
            };
            let mut calc_w = base_w.round();
            let mut calc_h = (calc_w / ratio).round();
            if calc_h > max_h {
                calc_h = max_h.round();
                calc_w = (calc_h * ratio).round();
            }
            (calc_w, calc_h)
        } else if ratio <= 0.95 {
            let min_h = 560.0_f64.min(max_h);
            let default_min_h = 680.0_f64.min(max_h);
            let base_h = match geometry.portrait_h.filter(|v| v.is_finite() && *v >= 480.0) {
                Some(saved) => saved.clamp(min_h, max_h),
                None => (area.height * 0.88).clamp(default_min_h, max_h),
            };
            let mut calc_h = base_h.round();
            let mut calc_w = (calc_h * ratio).round();
            if calc_w > max_w {
                calc_w = max_w.round();
                calc_h = (calc_w / ratio).round();
            }
            let min_pw = 380.0_f64.min(max_w);
            if calc_w < min_pw {
                calc_w = min_pw.round();
                calc_h = (calc_w / ratio).round().min(max_h);
            }
            (calc_w, calc_h)
        } else {
            let cap = max_w.min(max_h);
            let min_sq = 380.0_f64.min(cap);
            let default_min_sq = 540.0_f64.min(cap);
            let base = match geometry.square_w.filter(|v| v.is_finite() && *v >= 360.0) {
                Some(saved) => saved.clamp(min_sq, cap),
                None => stage_height
                    .filter(|v| v.is_finite() && *v > 240.0)
                    .unwrap_or(area.height * 0.72)
                    .clamp(default_min_sq, cap),
            };
            let calc_w = base.round();
            let calc_h = (calc_w / ratio).round().min(max_h);
            (calc_w, calc_h)
        };

        w = w.max(380.0).min(max_w).round();
        h = h.max(220.0).min(max_h).round();
        (w, h, ratio)
    }

    fn resolve_saved_center_pos(
        app: &AppHandle,
        center: PhysicalPosition<i32>,
        win_w: f64,
        win_h: f64,
    ) -> Option<(f64, f64, WorkArea)> {
        if center.x <= -10000 || center.y <= -10000 {
            return None;
        }
        let monitors = app.available_monitors().ok()?;
        for monitor in &monitors {
            let Some(area) = work_area_from_monitor(monitor) else {
                continue;
            };
            if area.contains_phys_point(center.x, center.y) {
                let cx = (center.x as f64) / area.scale;
                let cy = (center.y as f64) / area.scale;
                let (x, y) = area.centered_logical_pos(cx, cy, win_w, win_h);
                return Some((x, y, area));
            }
        }
        None
    }

    fn resolve_saved_logical_pos(
        app: &AppHandle,
        saved: PhysicalPosition<i32>,
        win_w: f64,
        win_h: f64,
    ) -> Option<(f64, f64, WorkArea)> {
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
                let (cx, cy) = area.clamp_logical_pos(lx, ly, win_w, win_h);
                return Some((cx, cy, area));
            }
        }
        None
    }

    fn compute_initial_position(
        app: &AppHandle,
        win_w: f64,
        win_h: f64,
        area: WorkArea,
        anchor_center: Option<PhysicalPosition<i32>>,
        last_pos: Option<PhysicalPosition<i32>>,
        geometry: &PersistedGeometry,
    ) -> (f64, f64, WorkArea) {
        if let Some(center) = anchor_center {
            if let Some(resolved) = resolve_saved_center_pos(app, center, win_w, win_h) {
                return resolved;
            }
        }
        if let Some(saved) = last_pos {
            if let Some(resolved) = resolve_saved_logical_pos(app, saved, win_w, win_h) {
                return resolved;
            }
        }
        if let (Some(rx), Some(ry)) = (geometry.last_x_ratio, geometry.last_y_ratio) {
            if rx.is_finite() && ry.is_finite() {
                let span_x = (area.width.max(win_w) - win_w).max(0.0);
                let span_y = (area.height.max(win_h) - win_h).max(0.0);
                let raw_x = area.x + (span_x * rx.clamp(0.0, 1.0)).round();
                let raw_y = area.y + (span_y * ry.clamp(0.0, 1.0)).round();
                let (x, y) = area.clamp_logical_pos(raw_x, raw_y, win_w, win_h);
                return (x, y, area);
            }
        }
        let gap = 16.0;
        let max_y = (area.y + area.height - win_h - 12.0).max(area.y);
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
                    let (x, y) = area.clamp_logical_pos(right_x, my.clamp(area.y, max_y), win_w, win_h);
                    return (x, y, area);
                }
                let left_x = mx - gap - win_w;
                if left_x >= area.x {
                    let (x, y) = area.clamp_logical_pos(left_x, my.clamp(area.y, max_y), win_w, win_h);
                    return (x, y, area);
                }
            }
        }
        let fallback_x = area.x + ((area.width - win_w) * 0.72).max(16.0);
        let fallback_y = area.y + ((area.height - win_h - 12.0) * 0.46).max(16.0);
        let (x, y) = area.clamp_logical_pos(fallback_x, fallback_y, win_w, win_h);
        (x, y, area)
    }

    fn resolve_anchor_center_phys(win: &WebviewWindow, area: WorkArea) -> (f64, f64) {
        let saved_anchor = {
            let st = lock_runtime();
            st.anchor_center
        };
        if let Some(anchor) = saved_anchor {
            if area.contains_phys_point(anchor.x, anchor.y) {
                return (anchor.x as f64, anchor.y as f64);
            }
        }
        if let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) {
            let cx = (pos.x as f64) + (size.width as f64) * 0.5;
            let cy = (pos.y as f64) + (size.height as f64) * 0.5;
            if cx.is_finite() && cy.is_finite() {
                let mut st = lock_runtime();
                st.anchor_center = Some(PhysicalPosition::new(cx.round() as i32, cy.round() as i32));
                return (cx, cy);
            }
        }
        (
            (area.phys_x as f64) + (area.phys_w as f64) * 0.5,
            (area.phys_y as f64) + (area.phys_h as f64) * 0.5,
        )
    }

    fn reposition_and_resize_window(
        win: &WebviewWindow,
        target_w: f64,
        target_h: f64,
        area: WorkArea,
    ) {
        let (anchor_cx, anchor_cy) = resolve_anchor_center_phys(win, area);
        {
            let mut st = lock_runtime();
            arm_settle_grace(&mut st);
            #[cfg(not(target_os = "windows"))]
            {
                st.ignore_resize_once = true;
            }
        }

        #[cfg(target_os = "windows")]
        {
            let scale = win
                .scale_factor()
                .ok()
                .filter(|s| s.is_finite() && *s > 0.0)
                .unwrap_or(area.scale);
            let client_phys_w = (target_w * scale).round() as i32;
            let client_phys_h = (target_h * scale).round() as i32;
            if win_aspect::set_bounds_atomic(
                win,
                (anchor_cx, anchor_cy),
                (client_phys_w, client_phys_h),
                (area.phys_x, area.phys_y, area.phys_w, area.phys_h),
            ) {
                return;
            }
        }

        let (lx, ly) =
            area.centered_logical_pos(anchor_cx / area.scale, anchor_cy / area.scale, target_w, target_h);
        let _ = win.set_position(Position::Logical(LogicalPosition::new(lx, ly)));
        let _ = win.set_size(Size::Logical(LogicalSize::new(target_w, target_h)));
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

    fn resolved_origin_bucket(bucket: &str, tab: &str) -> String {
        let trimmed = bucket.trim();
        if !trimmed.is_empty() {
            trimmed.to_string()
        } else if !tab.trim().is_empty() {
            tab.trim().to_string()
        } else {
            "home".to_string()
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
            origin_bucket: resolved_origin_bucket(&s.origin_bucket, &s.origin_tab),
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
        let synced_title = sync
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let synced_origin_kind = sync
            .origin_kind
            .as_deref()
            .filter(|s| *s == "home" || *s == "detail")
            .map(str::to_string);
        let synced_origin_bucket = sync
            .origin_bucket
            .as_deref()
            .map(str::trim)
            .filter(|s| {
                matches!(
                    *s,
                    "home" | "search" | "category" | "profile" | "ranks" | "settings"
                )
            })
            .map(str::to_string);
        let origin_tab = live
            .map(|l| l.origin_tab.clone())
            .or_else(|| session.map(|s| s.origin_tab.clone()))
            .unwrap_or_else(|| "home".to_string());
        let origin_bucket = synced_origin_bucket
            .or_else(|| {
                live.map(|l| l.origin_bucket.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .or_else(|| {
                session
                    .map(|s| s.origin_bucket.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| resolved_origin_bucket("", &origin_tab));
        ExtPlayerLiveState {
            video_id: sync.video_id,
            kind: live
                .map(|l| l.kind.clone())
                .or_else(|| session.map(|s| s.kind.clone()))
                .unwrap_or_else(|| "video".to_string()),
            title: synced_title
                .or_else(|| live.map(|l| l.title.clone()))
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
            origin_tab,
            origin_bucket,
            origin_stack_len: live
                .map(|l| l.origin_stack_len)
                .or_else(|| session.map(|s| s.origin_stack_len))
                .unwrap_or(0),
            origin_kind: synced_origin_kind
                .or_else(|| live.map(|l| l.origin_kind.clone()))
                .or_else(|| session.map(|s| s.origin_kind.clone()))
                .unwrap_or_else(|| "home".to_string()),
            entered_mode: live
                .map(|l| l.entered_mode.clone())
                .or_else(|| session.map(|s| s.entered_mode.clone()))
                .unwrap_or_else(|| "manual".to_string()),
        }
    }

    #[cfg(not(target_os = "windows"))]
    fn schedule_non_win_resize_settle(app: AppHandle, my_gen: u64, seq: u64) {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(140)).await;
            let _ = tokio::task::spawn_blocking(move || {
                let ratio = {
                    let st = lock_runtime();
                    if st.active_gen != my_gen || st.resize_debounce_seq != seq {
                        return;
                    }
                    st.last_ratio.unwrap_or(16.0 / 9.0)
                };
                let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) else {
                    return;
                };
                if win.is_maximized().unwrap_or(false)
                    || win.is_fullscreen().unwrap_or(false)
                    || win.is_minimized().unwrap_or(false)
                {
                    return;
                }
                let Ok(inner) = win.inner_size() else {
                    return;
                };
                let scale = win
                    .scale_factor()
                    .ok()
                    .filter(|s| s.is_finite() && *s > 0.0)
                    .unwrap_or(1.0);
                let lw = (inner.width as f64) / scale;
                let lh = (inner.height as f64) / scale;
                if lw < 360.0 || lh < 200.0 {
                    return;
                }
                let cur_ratio = lw / lh;
                let (final_w, final_h) = if (cur_ratio - ratio).abs() / ratio > 0.025 {
                    let area = win
                        .current_monitor()
                        .ok()
                        .flatten()
                        .and_then(|m| work_area_from_monitor(&m))
                        .unwrap_or_else(|| main_work_area(&app));
                    let target_w = lw.max(380.0).min(area.width).round();
                    let target_h = (target_w / ratio).max(220.0).min(area.height).round();
                    let final_w = (target_h * ratio).max(380.0).min(area.width).round();
                    {
                        let mut st = lock_runtime();
                        if st.active_gen == my_gen {
                            st.ignore_resize_once = true;
                        }
                    }
                    let _ = win.set_size(Size::Logical(LogicalSize::new(final_w, target_h)));
                    if let Ok(pos) = win.outer_position() {
                        let lx = (pos.x as f64) / area.scale;
                        let ly = (pos.y as f64) / area.scale;
                        let (cx, cy) = area.clamp_logical_pos(lx, ly, final_w, target_h);
                        if (cx - lx).abs() > 1.0 || (cy - ly).abs() > 1.0 {
                            let _ = win.set_position(Position::Logical(LogicalPosition::new(cx, cy)));
                        }
                    }
                    (final_w, target_h)
                } else {
                    (lw, lh)
                };
                let pos = win.outer_position().ok();
                let center = pos.and_then(|p| {
                    win.outer_size().ok().map(|s| {
                        PhysicalPosition::new(
                            p.x + (s.width as i32) / 2,
                            p.y + (s.height as i32) / 2,
                        )
                    })
                });
                record_user_geometry(&app, my_gen, Some((final_w, final_h)), pos, center);
            })
            .await;
        });
    }

    fn window_aspect_mismatch(win: &WebviewWindow, target_ratio: f64) -> bool {
        let Ok(inner) = win.inner_size() else {
            return true;
        };
        if inner.width == 0 || inner.height == 0 {
            return true;
        }
        let actual_ratio = (inner.width as f64) / (inner.height as f64);
        let target_landscape = target_ratio >= 1.0;
        let actual_landscape = actual_ratio >= 1.0;
        if target_landscape != actual_landscape {
            return true;
        }
        (actual_ratio - target_ratio).abs() / target_ratio.max(0.2) > 0.04
    }

    fn schedule_deferred_reveal_fallback(app: AppHandle, my_gen: u64, seq: u64) {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(DEFERRED_REVEAL_FALLBACK_MS)).await;
            let _op = WINDOW_OP_LOCK.lock().await;
            let should_focus = {
                let mut st = lock_runtime();
                if st.active_gen != my_gen
                    || !st.pending_reveal
                    || st.pending_reveal_seq != seq
                    || st.session.is_none()
                {
                    return;
                }
                st.pending_reveal = false;
                st.pending_focus
            };
            let _ = tokio::task::spawn_blocking(move || {
                if let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) {
                    if win.is_minimized().unwrap_or(false) {
                        let _ = win.unminimize();
                    }
                    let _ = win.show();
                    if should_focus {
                        let _ = win.set_focus();
                    }
                }
            })
            .await;
        });
    }

    fn open_blocking(app: AppHandle, mut payload: ExtPlayerSessionPayload) -> Result<(), String> {
        ensure_geometry_loaded(&app);
        let existing_win = app.get_webview_window(EXT_PLAYER_LABEL);
        let area = existing_win
            .as_ref()
            .and_then(|w| w.current_monitor().ok().flatten())
            .and_then(|m| work_area_from_monitor(&m))
            .unwrap_or_else(|| main_work_area(&app));
        let saved_geo = {
            let st = lock_runtime();
            st.geometry.clone()
        };
        let (win_w, win_h, new_ratio) = compute_target_size(
            payload.width,
            payload.height,
            payload.landscape_video,
            payload.stage_width,
            payload.stage_height,
            area,
            &saved_geo,
        );
        let defer_new_window = existing_win.is_none() && payload.defer_reveal;
        let skip_placeholder_resize = existing_win.is_some() && payload.defer_reveal;
        if !skip_placeholder_resize {
            ACTIVE_RATIO_BITS.store(new_ratio.to_bits(), Ordering::Release);
        }

        let (anchor_center, last_pos, prev_ratio, my_open_seq, existing_still_deferred, my_gen_existing) = {
            let mut st = lock_runtime();
            st.open_seq = st.open_seq.wrapping_add(1);
            payload.open_seq = st.open_seq;
            st.suppressed_destroy_gen = 0;
            let ac = st.anchor_center;
            let lp = st.last_pos;
            let pr = st.last_ratio;
            if !skip_placeholder_resize {
                st.last_ratio = Some(new_ratio);
            }
            let keep_deferred = existing_win.is_some() && st.pending_reveal && payload.defer_reveal;
            if defer_new_window || keep_deferred {
                st.pending_reveal = true;
                st.pending_focus = payload.entered_mode == "manual";
                st.pending_reveal_seq = payload.open_seq;
            } else {
                st.pending_reveal = false;
                st.pending_focus = false;
            }
            st.live = Some(live_from_session(&payload));
            st.session = Some(payload.clone());
            (ac, lp, pr, payload.open_seq, keep_deferred, st.active_gen)
        };

        if let Some(existing) = existing_win {
            let _ = existing.set_title(&payload.window_title);
            let _ = existing.set_always_on_top(payload.always_on_top);
            if existing_still_deferred {
                schedule_deferred_reveal_fallback(app.clone(), my_gen_existing, my_open_seq);
            } else {
                if existing.is_minimized().unwrap_or(false) {
                    let _ = existing.unminimize();
                }
                let _ = existing.show();
                let is_max = existing.is_maximized().unwrap_or(false);
                let is_fs = existing.is_fullscreen().unwrap_or(false);
                if !skip_placeholder_resize {
                    let ratio_changed = prev_ratio.is_none_or(|r| (r - new_ratio).abs() > 0.025)
                        || window_aspect_mismatch(&existing, new_ratio);
                    if !is_max && !is_fs && ratio_changed {
                        reposition_and_resize_window(&existing, win_w, win_h, area);
                    }
                }
                if payload.entered_mode == "manual" {
                    let _ = existing.set_focus();
                }
            }
            let _ = app.emit("hg:ext-player-session", &payload);
            return Ok(());
        }

        let (pos_x, pos_y, chosen_area) = compute_initial_position(
            &app,
            win_w,
            win_h,
            area,
            anchor_center,
            last_pos,
            &saved_geo,
        );
        let initial_center = PhysicalPosition::new(
            ((pos_x + win_w * 0.5) * chosen_area.scale).round() as i32,
            ((pos_y + win_h * 0.5) * chosen_area.scale).round() as i32,
        );
        let my_gen = {
            let mut st = lock_runtime();
            st.active_gen = st.active_gen.wrapping_add(1);
            st.suppressed_destroy_gen = 0;
            if st.anchor_center.is_none() {
                st.anchor_center = Some(initial_center);
            }
            arm_settle_grace(&mut st);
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
                .min_inner_size(380.0, 220.0)
                .position(pos_x, pos_y)
                .visible(!defer_new_window)
                .decorations(false)
                .shadow(true)
                .resizable(true)
                .minimizable(true)
                .maximizable(true)
                .always_on_top(payload.always_on_top)
                .theme(Some(Theme::Dark))
                .background_color(Color(0, 0, 0, 255))
                .focused(!defer_new_window && payload.entered_mode == "manual")
                .initialization_script("window.__HG_EXT_PLAYER_WINDOW__ = true;");

        let win = match builder.build() {
            Ok(w) => w,
            Err(e) => {
                let mut st = lock_runtime();
                if st.active_gen == my_gen {
                    st.session = None;
                    st.live = None;
                    st.pending_reveal = false;
                }
                return Err(e.to_string());
            }
        };

        if defer_new_window {
            schedule_deferred_reveal_fallback(app.clone(), my_gen, my_open_seq);
        }

        #[cfg(target_os = "windows")]
        {
            let initial_scale = win.scale_factor().unwrap_or(chosen_area.scale);
            win_aspect::install(app.clone(), &win, my_gen, initial_scale);
        }

        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        if let Some(wv) = app.get_webview(EXT_PLAYER_LABEL) {
            crate::linux_webview::configure(&wv);
        }

        let app_for_ev = app.clone();
        win.on_window_event(move |event| match event {
            WindowEvent::Moved(pos) => {
                if pos.x > -10000 && pos.y > -10000 {
                    let mut st = lock_runtime();
                    if st.active_gen == my_gen && !in_settle_grace(&st) && !st.pending_reveal {
                        st.last_pos = Some(*pos);
                        // Invalidate cached anchor center on user move so non-WM_EXITSIZEMOVE moves
                        // (e.g. Win+Arrow / macOS / Linux) re-anchor from the window's new live center.
                        st.anchor_center = None;
                    }
                }
            }
            #[cfg(not(target_os = "windows"))]
            WindowEvent::Resized(size) => {
                if size.width > 0 && size.height > 0 {
                    let next_seq = {
                        let mut st = lock_runtime();
                        if st.active_gen != my_gen || st.pending_reveal {
                            return;
                        }
                        if st.ignore_resize_once {
                            st.ignore_resize_once = false;
                            return;
                        }
                        st.resize_debounce_seq = st.resize_debounce_seq.wrapping_add(1);
                        st.resize_debounce_seq
                    };
                    schedule_non_win_resize_settle(app_for_ev.clone(), my_gen, next_seq);
                }
            }
            WindowEvent::Destroyed => {
                let closed_live = {
                    let mut st = lock_runtime();
                    if st.active_gen != my_gen {
                        return;
                    }
                    st.pending_reveal = false;
                    if st.suppressed_destroy_gen == my_gen {
                        None
                    } else {
                        st.session = None;
                        st.live.take()
                    }
                };
                let was_unexpected_close = closed_live.is_some();
                if let Some(live_state) = closed_live {
                    let _ = app_for_ev.emit("hg:ext-player-closed", &live_state);
                }
                // Always guarantee any libmpv session leased by ext-player is terminated on HWND destruction
                // (e.g. Alt+F4 or taskbar close where React unmount never runs).
                tauri::async_runtime::spawn(async move {
                    crate::native_player::close_for_window(EXT_PLAYER_LABEL).await;
                    if was_unexpected_close {
                        crate::media::clear_stream_caches();
                    }
                    #[cfg(target_os = "windows")]
                    {
                        let _ = tokio::task::spawn_blocking(win_aspect::trim_process_working_set).await;
                    }
                });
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

    pub async fn hydrate_media(
        app: AppHandle,
        payload: ExtPlayerHydrateMediaPayload,
    ) -> Result<(), String> {
        let updated_title = {
            let mut st = lock_runtime();
            let Some(ref mut s) = st.session else {
                return Ok(());
            };
            if s.video_id != payload.video_id || s.line_epoch != payload.line_epoch {
                return Ok(());
            }
            s.host_hydrating = false;
            s.ep = payload.ep.max(1);
            if let Some(ref t) = payload.title {
                if !t.trim().is_empty() {
                    s.title = t.clone();
                }
            }
            if let Some(ref author) = payload.author {
                s.author = Some(author.clone());
            }
            if let Some(ref desc) = payload.desc {
                s.desc = Some(desc.clone());
            }
            if payload.score.is_some() {
                s.score = payload.score;
            }
            if let Some(ref cover) = payload.cover_url {
                s.cover_url = Some(cover.clone());
            }
            if let Some(ref eps) = payload.episodes {
                s.episodes = eps.clone();
            }
            if let Some(ref url) = payload.play_url {
                if !url.trim().is_empty() {
                    s.play_url = url.clone();
                }
            }
            if let Some(ref url) = payload.raw_play_url {
                if !url.trim().is_empty() {
                    s.raw_play_url = url.clone();
                }
            }
            if let Some(ref url) = payload.main_url {
                if !url.trim().is_empty() {
                    s.main_url = Some(url.clone());
                }
            }
            if let Some(ref url) = payload.hevc_url {
                if !url.trim().is_empty() {
                    s.hevc_url = Some(url.clone());
                }
            }
            if let Some(ref quals) = payload.qualities {
                s.qualities = quals.clone();
            }
            if let Some(liked) = payload.liked {
                s.liked = liked;
            }
            if let Some(collected) = payload.collected {
                s.collected = collected;
            }
            if let Some(lc) = payload.like_count {
                s.like_count = lc;
            }
            if let Some(cc) = payload.collect_count {
                s.collect_count = cc;
            }
            let next_wt = payload
                .window_title
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string);
            if let Some(ref wt) = next_wt {
                s.window_title = wt.clone();
            }
            let updated_ep = s.ep;
            let updated_title_str = s.title.clone();
            if let Some(ref mut live) = st.live {
                live.ep = updated_ep;
                live.title = updated_title_str;
            }
            next_wt
        };
        let _ = app.emit("hg:ext-player-hydrated", &payload);
        if let Some(wt) = updated_title {
            let _ = tokio::task::spawn_blocking(move || {
                if let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) {
                    let _ = win.set_title(&wt);
                }
            })
            .await;
        }
        Ok(())
    }

    pub async fn sync_state(app: AppHandle, state: ExtPlayerStateSync) -> Result<(), String> {
        let should_reveal = state.reveal;
        let new_title = state
            .window_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let (title_changed, reveal_focus) = {
            let mut st = lock_runtime();
            let merged = merge_sync_state(&state, st.session.as_ref(), st.live.as_ref());
            if let Some(ref mut s) = st.session {
                s.video_id = merged.video_id;
                s.title = merged.title.clone();
                s.origin_kind = merged.origin_kind.clone();
                s.origin_bucket = merged.origin_bucket.clone();
                s.ep = merged.ep;
                s.start_time = merged.time_sec;
                s.duration = merged.duration;
                s.paused = merged.paused;
                s.rate = merged.rate;
                s.muted = merged.muted;
                s.volume = merged.volume;
            }
            st.live = Some(merged);
            let focus = if should_reveal && st.pending_reveal {
                st.pending_reveal = false;
                st.pending_focus
            } else {
                false
            };
            let next_title = if let Some(ref next_t) = new_title {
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
            };
            (next_title, focus)
        };
        if title_changed.is_some() || should_reveal {
            let _ = tokio::task::spawn_blocking(move || {
                if let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) {
                    if let Some(next_title) = title_changed {
                        let _ = win.set_title(&next_title);
                    }
                    if should_reveal {
                        if win.is_minimized().unwrap_or(false) {
                            let _ = win.unminimize();
                        }
                        let _ = win.show();
                        if reveal_focus {
                            let _ = win.set_focus();
                        }
                    }
                }
            })
            .await;
        }
        Ok(())
    }

    fn schedule_deferred_destroy(app: AppHandle, closed_gen: u64, clear_caches: bool) {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            let _op = WINDOW_OP_LOCK.lock().await;
            let should_destroy = {
                let st = lock_runtime();
                st.active_gen == closed_gen && st.session.is_none()
            };
            if !should_destroy {
                return;
            }
            // Guarantee libmpv lease is released even if a late open raced with close.
            crate::native_player::close_for_window(EXT_PLAYER_LABEL).await;
            if clear_caches {
                crate::media::clear_stream_caches();
            }
            let app_blank = app.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if let Some(win) = app_blank.get_webview_window(EXT_PLAYER_LABEL) {
                    #[cfg(target_os = "windows")]
                    win_aspect::release_webview_memory(&win);
                    #[cfg(not(target_os = "windows"))]
                    let _ = win;
                }
            })
            .await;
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            let still_should_destroy = {
                let st = lock_runtime();
                st.active_gen == closed_gen && st.session.is_none()
            };
            if !still_should_destroy {
                return;
            }
            let _ = tokio::task::spawn_blocking(move || {
                if let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) {
                    let _ = win.destroy();
                }
                #[cfg(target_os = "windows")]
                win_aspect::trim_process_working_set();
            })
            .await;
        });
    }

    pub async fn handback(
        app: AppHandle,
        state: ExtPlayerStateSync,
    ) -> Result<ExtPlayerLiveState, String> {
        let _op = WINDOW_OP_LOCK.lock().await;
        // Close the standalone window's native libmpv lease BEFORE main window starts playback.
        crate::native_player::close_for_window(EXT_PLAYER_LABEL).await;
        let (handback_state, closed_gen) = {
            let mut st = lock_runtime();
            let merged = merge_sync_state(&state, st.session.as_ref(), st.live.as_ref());
            let gen = st.active_gen;
            st.suppressed_destroy_gen = gen;
            st.pending_reveal = false;
            st.session = None;
            st.live = None;
            (merged, gen)
        };
        let _ = app.emit("hg:ext-player-stop", ());
        let _ = app.emit("hg:ext-player-handback", &handback_state);
        let app_for_win = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(win) = app_for_win.get_webview_window(EXT_PLAYER_LABEL) {
                let _ = win.hide();
            }
            focus_main(&app_for_win);
        })
        .await;
        schedule_deferred_destroy(app, closed_gen, false);
        Ok(handback_state)
    }

    pub async fn close(
        app: AppHandle,
        handback: bool,
        notify_main: bool,
    ) -> Result<Option<ExtPlayerLiveState>, String> {
        let _op = WINDOW_OP_LOCK.lock().await;
        crate::native_player::close_for_window(EXT_PLAYER_LABEL).await;
        let (live_state, closed_gen) = {
            let mut st = lock_runtime();
            let gen = st.active_gen;
            st.suppressed_destroy_gen = gen;
            st.pending_reveal = false;
            st.session = None;
            (st.live.take(), gen)
        };
        let _ = app.emit("hg:ext-player-stop", ());
        if notify_main {
            if let Some(ref live) = live_state {
                let _ = app.emit("hg:ext-player-closed", live);
            }
        }
        if !handback {
            crate::media::clear_stream_caches();
        }
        let app_for_win = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(win) = app_for_win.get_webview_window(EXT_PLAYER_LABEL) {
                let _ = win.hide();
            }
        })
        .await;
        schedule_deferred_destroy(app, closed_gen, !handback);
        Ok(live_state)
    }

    fn resize_for_video_blocking(app: &AppHandle, width: u32, height: u32) {
        let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) else {
            return;
        };
        let new_ratio = compute_ratio(width, height, width >= height);
        ACTIVE_RATIO_BITS.store(new_ratio.to_bits(), Ordering::Release);
        if win.is_maximized().unwrap_or(false)
            || win.is_fullscreen().unwrap_or(false)
            || win.is_minimized().unwrap_or(false)
        {
            let should_reveal = {
                let mut st = lock_runtime();
                if let Some(ref mut s) = st.session {
                    s.width = width;
                    s.height = height;
                    s.landscape_video = width >= height;
                }
                let was = st.pending_reveal;
                st.pending_reveal = false;
                (was, st.pending_focus)
            };
            if should_reveal.0 {
                let _ = win.show();
                if should_reveal.1 {
                    let _ = win.set_focus();
                }
            }
            return;
        }
        let actual_mismatch = window_aspect_mismatch(&win, new_ratio);
        let (should_resize, was_pending_reveal, should_focus, stage_w, stage_h, saved_geo) = {
            let mut st = lock_runtime();
            let was_pending = st.pending_reveal;
            let focus = st.pending_focus;
            st.pending_reveal = false;
            let changed = was_pending
                || actual_mismatch
                || st
                    .last_ratio
                    .is_none_or(|prev| (prev - new_ratio).abs() > 0.025);
            st.last_ratio = Some(new_ratio);
            if let Some(ref mut s) = st.session {
                s.width = width;
                s.height = height;
                s.landscape_video = width >= height;
            }
            let sw = st.session.as_ref().and_then(|s| s.stage_width);
            let sh = st.session.as_ref().and_then(|s| s.stage_height);
            (changed, was_pending, focus, sw, sh, st.geometry.clone())
        };
        if should_resize {
            let area = win
                .current_monitor()
                .ok()
                .flatten()
                .and_then(|m| work_area_from_monitor(&m))
                .unwrap_or_else(|| main_work_area(app));
            let (target_w, target_h, _) =
                compute_target_size(width, height, width >= height, stage_w, stage_h, area, &saved_geo);
            reposition_and_resize_window(&win, target_w, target_h, area);
        }
        if was_pending_reveal {
            let _ = win.show();
            if should_focus {
                let _ = win.set_focus();
            }
        }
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
        flush_main_geometry_sync(app);
        {
            let mut st = lock_runtime();
            st.suppressed_destroy_gen = st.active_gen;
            st.session = None;
            st.live = None;
        }
        crate::native_player::close_for_window_blocking(EXT_PLAYER_LABEL);
        if let Some(win) = app.get_webview_window(EXT_PLAYER_LABEL) {
            let _ = win.destroy();
        }
    }
}

#[cfg(not(all(desktop, not(target_env = "ohos"))))]
mod imp {
    use super::{
        ExtPlayerHydrateMediaPayload, ExtPlayerLiveState, ExtPlayerSessionPayload,
        ExtPlayerStateSync,
    };
    use serde_json::Value;
    use tauri::AppHandle;

    pub fn restore_and_track_main_window(_app: &AppHandle) {}

    pub async fn open(_app: AppHandle, _payload: ExtPlayerSessionPayload) -> Result<(), String> {
        Err(crate::i18n_err::key("error.extPlayerUnavailable"))
    }

    pub async fn get_session() -> Result<Option<ExtPlayerSessionPayload>, String> {
        Ok(None)
    }

    pub async fn hydrate_media(
        _app: AppHandle,
        _payload: ExtPlayerHydrateMediaPayload,
    ) -> Result<(), String> {
        Ok(())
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

    pub async fn close(
        _app: AppHandle,
        _handback: bool,
        _notify_main: bool,
    ) -> Result<Option<ExtPlayerLiveState>, String> {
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

pub fn restore_and_track_main_window(app: &AppHandle) {
    imp::restore_and_track_main_window(app);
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
pub async fn ext_player_hydrate_media(
    app: AppHandle,
    payload: ExtPlayerHydrateMediaPayload,
) -> Result<(), String> {
    imp::hydrate_media(app, payload).await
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
    webview: tauri::Webview,
    handback: bool,
) -> Result<Option<ExtPlayerLiveState>, String> {
    let notify_main = !handback && webview.label() == EXT_PLAYER_LABEL;
    imp::close(app, handback, notify_main).await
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
