import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent,
} from "react";
import ResizeHandles from "../app/shell/ResizeHandles";
import { api, platform } from "../shared/api/api";
import { tr, useLocale } from "../shared/i18n";
import { readStorage, STORAGE_KEYS } from "../shared/storage/storage";
import type { EnhanceStrength } from "../shared/model/store";
import { Button } from "../shared/ui/ios/controls";
import {
  IBack, ICheck, IChevronDown, IChevronUp, IClose, IInfo, ILink, IMinus, IPlayF,
} from "../shared/ui/icons";
import {
  BufferingIndicator, createPlaybackClock, PlaybackLock, PlayerControls, VideoSurface, type VideoHandle,
} from "../features/playback";
import { stepPlaybackRate } from "../features/playback/playbackRates";
import { useFsIdle } from "../features/feed/fsIdle";
import { DesktopSeekStepButtons } from "./DesktopPlayerExtControls";
import { IDownload, IMiniPlayer, IPin } from "./icons";
import {
  formatExtWindowTitle,
  setPopoutPinned,
  usePopoutPinned,
  type ExtPlayerSessionPayload,
} from "./miniPlayerStore";
import { toggleVideoInfoVisible, useVideoInfoVisible } from "./videoInfoStore";
import { copyVideoUrl } from "./videoUrl";
import "./desktopExt.css";

const KEY_SEEK_STEP_SECS = 5;
const VOLUME_WHEEL_STEP = 0.05;
const VOLUME_KEY_STEP = 0.1;

type PopoutPrefs = {
  ambientGlow: boolean;
  balanceVolume: boolean;
  fsIdleSecs: number;
  idleControlsTransparency: number;
  enhanceMode: "off" | "detail";
  enhanceStrength: EnhanceStrength;
};

function readPopoutPrefs(): PopoutPrefs {
  const defaults: PopoutPrefs = {
    ambientGlow: false,
    balanceVolume: false,
    fsIdleSecs: 3,
    idleControlsTransparency: 60,
    enhanceMode: "off",
    enhanceStrength: "standard",
  };
  try {
    const raw = readStorage(STORAGE_KEYS.app);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const idleSecs = typeof parsed.fsIdleSecs === "number" && Number.isFinite(parsed.fsIdleSecs)
      ? Math.max(0, Math.min(30, parsed.fsIdleSecs))
      : defaults.fsIdleSecs;
    const transparency = typeof parsed.idleControlsTransparency === "number" && Number.isFinite(parsed.idleControlsTransparency)
      ? Math.max(10, Math.min(90, Math.round(parsed.idleControlsTransparency)))
      : defaults.idleControlsTransparency;
    const rawEnhance = parsed.enhanceMode;
    const enhanceMode: "off" | "detail" =
      rawEnhance === "detail" || rawEnhance === "fsr" || rawEnhance === "cas" ? "detail" : "off";
    const rawStr = parsed.enhanceStrength;
    const enhanceStrength: EnhanceStrength =
      rawStr === "strong" || rawStr === "extreme" || rawStr === "standard" ? rawStr : "standard";
    return {
      ambientGlow: Boolean(parsed.ambientGlow),
      balanceVolume: Boolean(parsed.balanceVolume),
      fsIdleSecs: idleSecs,
      idleControlsTransparency: transparency,
      enhanceMode,
      enhanceStrength,
    };
  } catch {
    return defaults;
  }
}

function pickUrlFromPlayInfo(info: Record<string, unknown>, preferHevc: boolean): string {
  const streams = (info.streams && typeof info.streams === "object"
    ? info.streams
    : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (preferHevc) {
    const hevc = str(streams.hevc) || str(info.video_url_hevc);
    if (hevc) return hevc;
  }
  const main = str(streams.main) || str(info.video_url) || str(streams.hevc) || str(info.video_url_hevc);
  if (main) return main;
  const qualities = Array.isArray(info.qualities) ? info.qualities : [];
  for (const item of qualities) {
    if (item && typeof item === "object") {
      const u = str((item as Record<string, unknown>).url);
      if (u) return u;
    }
  }
  return "";
}

export default function ExtPlayerWindow() {
  useLocale();
  const pinned = usePopoutPinned();
  const infoVisible = useVideoInfoVisible();

  const [prefs, setPrefs] = useState<PopoutPrefs>(readPopoutPrefs);
  const [session, setSession] = useState<ExtPlayerSessionPayload | null>(null);
  const [paused, setPaused] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [err, setErr] = useState("");
  const [retrySeq, setRetrySeq] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [controlsLocked, setControlsLocked] = useState(false);
  const [desktopScrubbing, setDesktopScrubbing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [epLoading, setEpLoading] = useState(false);
  const [toastMsg, setToastMsg] = useState("");

  const playerRootRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<VideoHandle | null>(null);
  const clock = useMemo(() => createPlaybackClock(), []);
  const toastTimerRef = useRef(0);
  const dragOriginRef = useRef<{ x: number; y: number; started: boolean } | null>(null);
  const suppressNextClickRef = useRef(false);

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const liveTimeRef = useRef(0);
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const lastSyncMsRef = useRef(0);
  const lastHistoryMsRef = useRef(0);
  const handbackSentRef = useRef(false);
  const seekedInitialKeyRef = useRef("");

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(""), 1400);
  }, []);

  useEffect(() => () => window.clearTimeout(toastTimerRef.current), []);

  useEffect(() => {
    document.documentElement.dataset.extVideoInfo = infoVisible ? "visible" : "hidden";
    return () => {
      delete document.documentElement.dataset.extVideoInfo;
    };
  }, [infoVisible]);

  useEffect(() => {
    document.documentElement.dataset.desktopFs = fullscreen ? "true" : "false";
    return () => {
      delete document.documentElement.dataset.desktopFs;
    };
  }, [fullscreen]);

  useEffect(() => {
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === STORAGE_KEYS.app) {
        setPrefs(readPopoutPrefs());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const [mouseLeft, setMouseLeft] = useState(false);
  const mouseLeftRef = useRef(false);
  mouseLeftRef.current = mouseLeft;
  const idleSuspended = paused || waiting || !duration || Boolean(err) || controlsLocked || desktopScrubbing || menuOpen;
  const { idle, wake, phase, stageProps } = useFsIdle(
    true,
    fullscreen,
    prefs.fsIdleSecs,
    prefs.idleControlsTransparency,
    playerRootRef,
    idleSuspended,
  );
  const chromeIdle = idle || phase === "hidden" || (mouseLeft && !idleSuspended) || controlsLocked;

  const wakeFromUserActivity = useCallback(() => {
    if (mouseLeftRef.current) {
      mouseLeftRef.current = false;
      setMouseLeft(false);
    }
    wake();
  }, [wake]);

  const applyIncomingSession = useCallback((next: ExtPlayerSessionPayload | null) => {
    if (!next) return;
    handbackSentRef.current = false;
    seekedInitialKeyRef.current = "";
    liveTimeRef.current = Math.max(0, next.startTime || 0);
    setSession(next);
    setErr("");
    setWaiting(false);
    setPaused(next.paused);
    pausedRef.current = next.paused;
    setDuration(next.duration || 0);
    durationRef.current = next.duration || 0;
    setMuted(next.muted);
    mutedRef.current = next.muted;
    setVolume(next.volume);
    volumeRef.current = next.volume;
    setRate(next.rate > 0 ? next.rate : 1);
    rateRef.current = next.rate > 0 ? next.rate : 1;
    clock.publish(Math.max(0, next.startTime || 0));
    wakeFromUserActivity();
  }, [clock, wakeFromUserActivity]);

  useEffect(() => {
    let alive = true;
    let unlistenSession: UnlistenFn | null = null;
    let unlistenResize: UnlistenFn | null = null;

    void invoke<ExtPlayerSessionPayload | null>("ext_player_get_session")
      .then((initial) => {
        if (alive && initial) applyIncomingSession(initial);
      })
      .catch(() => {});

    void listen<ExtPlayerSessionPayload>("hg:ext-player-session", (ev) => {
      if (alive && ev.payload) applyIncomingSession(ev.payload);
    })
      .then((fn) => {
        if (alive) unlistenSession = fn;
        else fn();
      })
      .catch(() => {});

    const win = getCurrentWindow();
    void win.isFullscreen().then((fs) => { if (alive) setFullscreen(Boolean(fs)); }).catch(() => {});
    void win.onResized(() => {
      void win.isFullscreen().then((fs) => { if (alive) setFullscreen(Boolean(fs)); }).catch(() => {});
    })
      .then((fn) => {
        if (alive) unlistenResize = fn;
        else fn();
      })
      .catch(() => {});

    return () => {
      alive = false;
      unlistenSession?.();
      unlistenResize?.();
    };
  }, [applyIncomingSession]);

  const syncStateToHost = useCallback((
    force: boolean,
    overrides?: Partial<{
      ep: number;
      timeSec: number;
      duration: number;
      paused: boolean;
      rate: number;
      muted: boolean;
      volume: number;
      windowTitle: string;
    }>,
  ) => {
    const s = sessionRef.current;
    if (!s || handbackSentRef.current) return;
    const now = Date.now();
    if (!force && now - lastSyncMsRef.current < 240) return;
    lastSyncMsRef.current = now;
    void invoke("ext_player_sync_state", {
      state: {
        videoId: s.videoId,
        ep: overrides?.ep ?? s.ep,
        timeSec: overrides?.timeSec ?? liveTimeRef.current,
        duration: overrides?.duration ?? durationRef.current,
        paused: overrides?.paused ?? pausedRef.current,
        rate: overrides?.rate ?? rateRef.current,
        muted: overrides?.muted ?? mutedRef.current,
        volume: overrides?.volume ?? volumeRef.current,
        windowTitle: overrides?.windowTitle ?? null,
      },
    }).catch(() => {});
  }, []);

  const reportHistoryToHost = useCallback((timeSec: number, durSec: number, epOverride?: number) => {
    const s = sessionRef.current;
    if (!s || s.kind !== "video" || s.videoId <= 0 || durSec <= 0) return;
    void invoke("ext_player_report_history", {
      payload: {
        videoId: s.videoId,
        ep: epOverride ?? s.ep,
        timeSec: Math.max(0, timeSec),
        duration: durSec,
      },
    }).catch(() => {});
  }, []);

  const handleTime = useCallback((t: number) => {
    if (!Number.isFinite(t) || t < 0) return;
    liveTimeRef.current = t;
    clock.publish(t);
    syncStateToHost(false, { timeSec: t });
    const now = Date.now();
    if (now - lastHistoryMsRef.current >= 5000 && durationRef.current > 0) {
      lastHistoryMsRef.current = now;
      reportHistoryToHost(t, durationRef.current);
    }
  }, [clock, reportHistoryToHost, syncStateToHost]);

  const handleDuration = useCallback((d: number) => {
    if (Number.isFinite(d) && d > 0) {
      durationRef.current = d;
      setDuration(d);
      syncStateToHost(true, { duration: d });
      const s = sessionRef.current;
      if (s && s.startTime > 1) {
        const initKey = `${s.openSeq ?? 0}:${s.lineEpoch}:${s.videoId}:${s.ep}`;
        if (seekedInitialKeyRef.current !== initKey) {
          seekedInitialKeyRef.current = initKey;
          const el = videoRef.current?.el();
          if (el && Math.abs(el.currentTime - s.startTime) > 1.5) {
            const clamped = Math.min(s.startTime, Math.max(0, d - 0.5));
            videoRef.current?.seek(clamped, "ext_popout_init");
            liveTimeRef.current = clamped;
            clock.publish(clamped);
          }
        }
      }
    }
  }, [clock, syncStateToHost]);

  const handleSeek = useCallback((t: number, source?: string) => {
    const max = durationRef.current > 0 ? Math.max(0, durationRef.current - 0.15) : Number.POSITIVE_INFINITY;
    const clamped = Math.max(0, Math.min(max, t));
    videoRef.current?.seek(clamped, source);
    liveTimeRef.current = clamped;
    clock.publish(clamped);
    syncStateToHost(true, { timeSec: clamped });
  }, [clock, syncStateToHost]);

  const switchEpisode = useCallback(async (delta: -1 | 1) => {
    const s = sessionRef.current;
    if (!s || epLoading || s.episodes.length <= 1) return;
    const curIdx = s.episodes.findIndex((e) => e.ep_num === s.ep);
    if (curIdx < 0) return;
    const nextEpItem = s.episodes[curIdx + delta];
    if (!nextEpItem) return;

    reportHistoryToHost(liveTimeRef.current, durationRef.current, s.ep);
    setEpLoading(true);
    setErr("");
    setWaiting(true);
    try {
      const info = await api.play(s.videoId, nextEpItem.ep_num, true);
      const url = pickUrlFromPlayInfo(info as unknown as Record<string, unknown>, s.preferHevc);
      if (url) {
        const nextTitle = formatExtWindowTitle(s.title, nextEpItem.ep_num, s.episodes.length);
        liveTimeRef.current = 0;
        durationRef.current = 0;
        clock.publish(0);
        setDuration(0);
        setPaused(false);
        pausedRef.current = false;
        setSession((prev) => (prev ? {
          ...prev,
          ep: nextEpItem.ep_num,
          rawPlayUrl: url,
          playUrl: url,
          startTime: 0,
          paused: false,
          duration: 0,
          windowTitle: nextTitle,
        } : prev));
        syncStateToHost(true, {
          ep: nextEpItem.ep_num,
          timeSec: 0,
          duration: 0,
          paused: false,
          windowTitle: nextTitle,
        });
        showToast(tr("ext.epShort", nextEpItem.ep_num));
      }
    } finally {
      setEpLoading(false);
    }
  }, [clock, epLoading, reportHistoryToHost, showToast, syncStateToHost]);

  const handleHandback = useCallback(() => {
    const s = sessionRef.current;
    if (!s || handbackSentRef.current) return;
    handbackSentRef.current = true;
    const elTime = videoRef.current?.el()?.currentTime;
    const curTime = elTime !== undefined && Number.isFinite(elTime) && elTime >= 0
      ? elTime
      : liveTimeRef.current;
    const wasPaused = pausedRef.current;
    const curDur = durationRef.current || s.duration || 0;
    videoRef.current?.pause("ext_handback");
    void invoke("ext_player_handback", {
      state: {
        videoId: s.videoId,
        ep: s.ep,
        timeSec: curTime,
        duration: curDur,
        paused: wasPaused,
        rate: rateRef.current,
        muted: mutedRef.current,
        volume: volumeRef.current,
        windowTitle: null,
      },
    }).catch(() => {
      handbackSentRef.current = false;
    });
  }, []);

  const handleCloseWindow = useCallback(async () => {
    const s = sessionRef.current;
    if (s) {
      const elTime = videoRef.current?.el()?.currentTime;
      const curTime = elTime !== undefined && Number.isFinite(elTime) && elTime >= 0
        ? elTime
        : liveTimeRef.current;
      videoRef.current?.pause("ext_close");
      await invoke("ext_player_sync_state", {
        state: {
          videoId: s.videoId,
          ep: s.ep,
          timeSec: curTime,
          duration: durationRef.current || s.duration || 0,
          paused: pausedRef.current,
          rate: rateRef.current,
          muted: mutedRef.current,
          volume: volumeRef.current,
          windowTitle: null,
        },
      }).catch(() => {});
    }
    await getCurrentWindow().close().catch(() => {});
  }, []);

  const handleTogglePin = useCallback(async () => {
    const next = !pinned;
    try {
      await getCurrentWindow().setAlwaysOnTop(next);
      setPopoutPinned(next);
      showToast(next ? tr("ext.popoutPinnedOn") : tr("ext.popoutPinnedOff"));
    } catch {
      // Ignore desktop window manager failures.
    }
  }, [pinned, showToast]);

  const handleToggleFullscreen = useCallback(async () => {
    try {
      const next = !fullscreen;
      await getCurrentWindow().setFullscreen(next);
      setFullscreen(next);
    } catch {
      // Ignore fullscreen toggle errors.
    }
  }, [fullscreen]);

  const handleCopyUrl = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    const ok = await copyVideoUrl(s.rawPlayUrl, s.playUrl);
    if (ok) {
      setCopiedUrl(true);
      showToast(tr("ext.videoUrlCopied"));
      window.setTimeout(() => setCopiedUrl(false), 1600);
    } else {
      showToast(tr("ext.videoUrlCopyFailed"));
    }
  }, [showToast]);

  const handleOpenDownload = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    void invoke("ext_player_open_download", {
      payload: {
        videoId: s.videoId,
        title: s.title,
        currentEp: s.ep,
        currentStreamUrl: s.rawPlayUrl || s.playUrl,
        episodes: s.episodes,
        preferHevc: s.preferHevc,
        preferQuality: s.qualityLabel,
      },
    }).catch(() => {});
  }, []);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    syncStateToHost(true, { muted: next });
    showToast(next ? tr("common.mute") : tr("feed.unmute"));
  }, [showToast, syncStateToHost]);

  const changeVolume = useCallback((nextRaw: number, notify = false) => {
    const next = Math.max(0, Math.min(1, Math.round(nextRaw * 100) / 100));
    volumeRef.current = next;
    setVolume(next);
    if (next > 0 && mutedRef.current) {
      mutedRef.current = false;
      setMuted(false);
    } else if (next === 0 && !mutedRef.current) {
      mutedRef.current = true;
      setMuted(true);
    }
    syncStateToHost(true, { volume: next, muted: mutedRef.current });
    if (notify) {
      showToast(`${tr("player.volume")} ${Math.round(next * 100)}%`);
    }
  }, [showToast, syncStateToHost]);

  const changeRate = useCallback((next: number, notify = false) => {
    rateRef.current = next;
    setRate(next);
    videoRef.current?.rate(next);
    syncStateToHost(true, { rate: next });
    if (notify) {
      showToast(next === 1 ? tr("player.normal") : `${next}x`);
    }
  }, [showToast, syncStateToHost]);

  const handleReplay = useCallback(() => {
    handleSeek(0, "desktop_replay");
    videoRef.current?.play("desktop_replay");
    showToast(tr("feed.replayingFromStart"));
  }, [handleSeek, showToast]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "p" && !e.altKey) {
        e.preventDefault();
        void handleTogglePin();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || controlsLocked) return;
      const key = e.key;
      if (key === " " || key === "k" || key === "K") {
        e.preventDefault();
        videoRef.current?.toggle();
        wakeFromUserActivity();
      } else if (key === "ArrowLeft") {
        e.preventDefault();
        handleSeek(liveTimeRef.current - KEY_SEEK_STEP_SECS, "ext_key");
        showToast(tr("feed.rewindS", KEY_SEEK_STEP_SECS));
        wakeFromUserActivity();
      } else if (key === "ArrowRight") {
        e.preventDefault();
        handleSeek(liveTimeRef.current + KEY_SEEK_STEP_SECS, "ext_key");
        showToast(tr("feed.forwardS", KEY_SEEK_STEP_SECS));
        wakeFromUserActivity();
      } else if (key === "ArrowUp") {
        e.preventDefault();
        changeVolume(volumeRef.current + VOLUME_KEY_STEP, true);
        wakeFromUserActivity();
      } else if (key === "ArrowDown") {
        e.preventDefault();
        changeVolume(volumeRef.current - VOLUME_KEY_STEP, true);
        wakeFromUserActivity();
      } else if (key === "m" || key === "M") {
        e.preventDefault();
        toggleMute();
        wakeFromUserActivity();
      } else if (key === "f" || key === "F") {
        e.preventDefault();
        void handleToggleFullscreen();
      } else if (key === "r" || key === "R") {
        e.preventDefault();
        handleReplay();
        wakeFromUserActivity();
      } else if (key === "i" || key === "I") {
        e.preventDefault();
        toggleVideoInfoVisible();
        wakeFromUserActivity();
      } else if (key === "<" || key === ">") {
        e.preventDefault();
        const next = stepPlaybackRate(rateRef.current, key === ">" ? 1 : -1);
        changeRate(next, true);
        wakeFromUserActivity();
      } else if (key === "Escape" && fullscreen) {
        e.preventDefault();
        void handleToggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    changeRate, changeVolume, controlsLocked, fullscreen, handleReplay,
    handleSeek, handleToggleFullscreen, handleTogglePin, showToast, toggleMute, wakeFromUserActivity,
  ]);

  const handleStagePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || fullscreen || controlsLocked) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, input, [role='menu'], [role='slider']")) return;
    dragOriginRef.current = { x: e.clientX, y: e.clientY, started: false };
  }, [controlsLocked, fullscreen]);

  const handleStagePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.started) return;
    if ((e.buttons & 1) === 0) {
      dragOriginRef.current = null;
      return;
    }
    const dx = e.clientX - origin.x;
    const dy = e.clientY - origin.y;
    if (Math.hypot(dx, dy) > 6) {
      origin.started = true;
      dragOriginRef.current = null;
      suppressNextClickRef.current = true;
      void getCurrentWindow().startDragging().catch(() => {});
    }
  }, []);

  const handleStagePointerEnd = useCallback(() => {
    dragOriginRef.current = null;
  }, []);

  const handleStageWheel = useCallback((e: ReactWheelEvent<HTMLDivElement>) => {
    if (controlsLocked || menuOpen) return;
    if (Math.abs(e.deltaY) < 4) return;
    const delta = e.deltaY < 0 ? VOLUME_WHEEL_STEP : -VOLUME_WHEEL_STEP;
    changeVolume((mutedRef.current ? 0 : volumeRef.current) + delta, true);
    wakeFromUserActivity();
  }, [changeVolume, controlsLocked, menuOpen, wakeFromUserActivity]);

  const pictureEnhancement = useMemo(
    () => ({ enabled: prefs.enhanceMode === "detail", strength: prefs.enhanceStrength }),
    [prefs.enhanceMode, prefs.enhanceStrength],
  );

  if (!session) {
    return (
      <div className="hg-player-ui fixed inset-0 overflow-hidden bg-black player-root player-surface ext-popout-surface">
        {platform !== "macos" && <ResizeHandles />}
      </div>
    );
  }

  const epIdx = session.episodes.findIndex((e) => e.ep_num === session.ep);
  const canPrev = session.episodes.length > 1 && epIdx > 0;
  const canNext = session.episodes.length > 1 && epIdx >= 0 && epIdx < session.episodes.length - 1;
  const streamKey = `ext-popout:${session.openSeq ?? 0}:${session.lineEpoch}:${session.videoId}:${session.ep}:${retrySeq}`;
  const pinShortcutLabel = platform === "macos" ? "⌘+Shift+P" : "Ctrl+Shift+P";

  return (
    <div
      ref={playerRootRef}
      className={`hg-player-ui fixed inset-0 overflow-hidden bg-black player-root player-surface ext-popout-surface ${controlsLocked ? "is-locked" : ""} ${chromeIdle && !controlsLocked ? "is-idle" : ""}`}
      data-scrubbing={desktopScrubbing ? "true" : undefined}
      {...stageProps}
      onPointerEnter={() => {
        wakeFromUserActivity();
      }}
      onMouseEnter={() => {
        wakeFromUserActivity();
      }}
      onPointerMove={(e) => {
        if (mouseLeftRef.current || idle || phase !== "visible") {
          wakeFromUserActivity();
        } else {
          stageProps.onPointerMove?.(e);
        }
      }}
      onMouseMove={() => {
        if (chromeIdle && !controlsLocked) {
          wakeFromUserActivity();
        }
      }}
      onPointerDownCapture={(e) => {
        if (mouseLeftRef.current || idle) {
          mouseLeftRef.current = false;
          setMouseLeft(false);
          wake();
        }
        stageProps.onPointerDownCapture?.(e);
      }}
      onMouseLeave={() => {
        if (!pausedRef.current && !desktopScrubbing && !menuOpen && !controlsLocked && !waiting && !err) {
          mouseLeftRef.current = true;
          setMouseLeft(true);
        }
      }}
    >
      <div className="absolute inset-0" inert={controlsLocked}>
        <div
          data-playback-surface=""
          className="absolute inset-0"
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerEnd}
          onPointerCancel={handleStagePointerEnd}
          onDoubleClick={() => { void handleToggleFullscreen(); }}
          onWheel={handleStageWheel}
        >
          <VideoSurface
            ref={videoRef}
            src={session.playUrl}
            poster={session.coverUrl}
            autoPlay={!session.paused}
            active
            reportPortraitDock={false}
            ambientGlow={prefs.ambientGlow}
            balanceVolume={prefs.balanceVolume}
            pictureEnhancement={pictureEnhancement}
            muted={muted}
            volume={volume}
            rate={rate}
            fit="contain"
            initialStartTime={session.startTime}
            initialStartKey={streamKey}
            initialStartDuration={session.duration}
            measurementKey={streamKey}
            streamKey={streamKey}
            onClick={() => {
              if (suppressNextClickRef.current) {
                suppressNextClickRef.current = false;
                return;
              }
              videoRef.current?.toggle();
            }}
            onTime={handleTime}
            onDuration={handleDuration}
            onSize={(w, h) => {
              if (w > 0 && h > 0) {
                void invoke("ext_player_resize_for_video", { width: w, height: h }).catch(() => {});
              }
            }}
            onPlay={() => {
              pausedRef.current = false;
              setPaused(false);
              syncStateToHost(true, { paused: false });
            }}
            onPlaying={() => {
              pausedRef.current = false;
              setPaused(false);
              setWaiting(false);
              setErr("");
              syncStateToHost(true, { paused: false });
            }}
            onPause={() => {
              pausedRef.current = true;
              setPaused(true);
              syncStateToHost(true, { paused: true });
            }}
            onWaiting={() => setWaiting(true)}
            onSeekWaitResolved={() => setWaiting(false)}
            onClearError={() => setErr("")}
            onError={(msg) => {
              setErr(msg);
              setWaiting(false);
            }}
            onSeeked={() => {
              const cur = videoRef.current?.el()?.currentTime;
              if (cur !== undefined && Number.isFinite(cur)) {
                liveTimeRef.current = cur;
                clock.publish(cur);
                syncStateToHost(true, { timeSec: cur });
              }
            }}
            onEnded={() => {
              if (canNext) void switchEpisode(1);
            }}
          />
        </div>

        {/* 顶部覆盖层：复刻原版 .desktop-context-header，无系统标题栏，随闲置自动隐藏 */}
        <div className="desktop-context-header ext-popout-header" data-tauri-drag-region>
          <Button
            onClick={handleHandback}
            aria-label={tr("ext.miniRestore")}
            data-tooltip={tr("ext.miniRestore")}
          >
            <IBack size={17} />
          </Button>
          <span data-tauri-drag-region>{session.title}</span>
          {session.episodes.length > 1 && epIdx >= 0 && (
            <small data-tauri-drag-region>
              {String(epIdx + 1).padStart(2, "0")} / {String(session.episodes.length).padStart(2, "0")}
            </small>
          )}
          <div className="ext-popout-win-tools">
            <Button
              className={pinned ? "is-active" : ""}
              aria-label={tr("app.alwaysOnTop")}
              aria-pressed={pinned}
              data-tooltip={`${pinned ? tr("app.unpinWindow") : tr("app.alwaysOnTop")} (${pinShortcutLabel})`}
              onClick={() => void handleTogglePin()}
            >
              <IPin size={16} strokeWidth={1.7} />
            </Button>
            <Button
              aria-label={tr("app.minimize")}
              data-tooltip={tr("app.minimize")}
              onClick={() => void getCurrentWindow().minimize().catch(() => {})}
            >
              <IMinus size={16} strokeWidth={1.7} />
            </Button>
            <Button
              className="is-close"
              aria-label={tr("common.closeWindow")}
              data-tooltip={tr("common.closeWindow")}
              onClick={() => void handleCloseWindow()}
            >
              <IClose size={16} strokeWidth={1.7} />
            </Button>
          </div>
        </div>

        {/* 右侧操作栏：复用原版 .desktop-social，复制地址与下载对齐主播放器 */}
        <div className="absolute z-20 flex flex-col items-center desktop-social">
          {session.episodes.length > 1 && (
            <div className="desktop-browse-inline">
              <Button
                onClick={() => void switchEpisode(-1)}
                disabled={!canPrev || epLoading}
                aria-label={tr("ext.miniPrevEp")}
                data-tooltip={tr("ext.miniPrevEp")}
              >
                <IChevronUp size={19} strokeWidth={1.8} />
              </Button>
              <Button
                onClick={() => void switchEpisode(1)}
                disabled={!canNext || epLoading}
                aria-label={tr("ext.miniNextEp")}
                data-tooltip={tr("ext.miniNextEp")}
              >
                <IChevronDown size={19} strokeWidth={1.8} />
              </Button>
              {epIdx >= 0 && (
                <small>
                  {String(epIdx + 1).padStart(2, "0")} / {String(session.episodes.length).padStart(2, "0")}
                </small>
              )}
            </div>
          )}

          <Button
            type="button"
            className={`flex flex-col items-center justify-center pressable ext-social-btn ${copiedUrl ? "is-copied" : ""}`}
            aria-label={tr("ext.copyVideoUrl")}
            data-tooltip={copiedUrl ? tr("ext.videoUrlCopied") : tr("ext.copyVideoUrl")}
            onClick={() => void handleCopyUrl()}
          >
            {copiedUrl
              ? <ICheck size={26} className="text-emerald-400" />
              : <ILink size={26} className="text-white tsh" />}
          </Button>

          <Button
            type="button"
            className="flex flex-col items-center justify-center pressable ext-social-btn"
            aria-label={tr("ext.downloadVideo")}
            data-tooltip={tr("ext.downloadVideo")}
            onClick={handleOpenDownload}
          >
            <IDownload size={26} className="text-white tsh" />
          </Button>
        </div>

        {/* 左下角视频信息层：直接复用原版 .desktop-video-meta（受 I 键与信息按钮独立控制） */}
        <div className="desktop-feed-bottom-scrim" aria-hidden="true" />
        <div className="desktop-video-meta" data-scrubbing={desktopScrubbing ? "true" : undefined}>
          <div className="flex items-center gap-2 min-w-0">
            {!!session.author && (
              <span className="min-w-0 text-[16px] font-bold text-white tsh truncate">
                @{session.author}
              </span>
            )}
            {session.episodes.length > 0 && (
              <span
                className="shrink-0 px-1.5 py-px rounded-md text-[12px] font-bold text-white"
                style={{ background: "rgba(255,255,255,.16)" }}
              >
                {tr("feed.epWithValue", session.ep, session.episodes.length)}
              </span>
            )}
            {!!session.score && (
              <span className="shrink-0 text-[12px] font-bold hg-gold hg-ov-shadow">
                {tr("feed.pts", session.score.toFixed(1))}
              </span>
            )}
          </div>
          <p className="mt-1 text-[14px] leading-snug hg-ink-2 hg-ov-shadow clamp-2">{session.title}</p>
          {session.desc && (
            <p className="mt-1 text-[12px] leading-relaxed hg-ink-4 clamp-1">{session.desc}</p>
          )}
        </div>

        {/* 暂停 / 缓冲 / 失败重试：复刻原版 FeedItemChrome */}
        {paused && !err && !desktopScrubbing && (
          <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
            <Button
              type="button"
              aria-label={tr("settings.group.playback")}
              onClick={() => videoRef.current?.play("ext_popout_center")}
              className="w-[66px] h-[66px] rounded-full flex items-center justify-center pointer-events-auto pressable"
              style={{ background: "rgba(0,0,0,.64)", boxShadow: "inset 0 0 0 1px rgba(255,255,255,.14)" }}
            >
              <IPlayF size={28} className="hg-ink ml-0.5" />
            </Button>
          </div>
        )}

        {waiting && !err && !paused && !desktopScrubbing && (
          <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
            <BufferingIndicator key={streamKey} delayMs={750} />
          </div>
        )}

        {err && (
          <div className="absolute inset-0 z-20 flex items-center justify-center px-4 pointer-events-none">
            <div
              className="max-w-[min(320px,calc(100vw-32px))] rounded-[22px] px-6 py-5 flex flex-col items-center gap-3 text-[14px] text-white/95 border border-white/15 shadow-2xl pointer-events-auto"
              style={{ background: "rgba(24,24,28,.92)" }}
            >
              <span className="font-semibold">{tr("feed.videoTemporarilyUnavailable")}</span>
              <span className="text-[12px] text-white/75 max-w-[268px] leading-relaxed text-center break-words">
                {err}
              </span>
              <Button
                className="mt-1 min-h-10 px-6 rounded-full bg-white text-[#191919] text-[13.5px] font-semibold pressable"
                onClick={() => {
                  setErr("");
                  setWaiting(true);
                  setRetrySeq((n) => n + 1);
                }}
              >
                {tr("common.retry")}
              </Button>
            </div>
          </div>
        )}

        {/* 直接复用原版桌面控制条 PlayerControls */}
        <PlayerControls
          paused={paused}
          clock={clock}
          duration={duration}
          rate={rate}
          muted={muted}
          volume={volume}
          fullscreen={fullscreen}
          visible={!chromeIdle}
          seekEnabled={!controlsLocked}
          seekKey={streamKey}
          nextDisabled={!canNext || epLoading}
          nextTitle={tr("ext.miniNextEp")}
          onMenuOpenChange={setMenuOpen}
          onToggle={() => videoRef.current?.toggle()}
          onSeek={handleSeek}
          onScrubbingChange={setDesktopScrubbing}
          onRate={(r) => changeRate(r, false)}
          onMute={toggleMute}
          onVolume={(v) => changeVolume(v, false)}
          onLock={() => setControlsLocked(true)}
          onFullscreen={() => void handleToggleFullscreen()}
          onReplay={handleReplay}
          onNext={session.episodes.length > 1 ? () => void switchEpisode(1) : undefined}
          leftExtraControls={(
            <DesktopSeekStepButtons
              clock={clock}
              duration={duration}
              disabled={!session.playUrl}
              onSeek={handleSeek}
              onNotify={showToast}
            />
          )}
          infoExtraControls={(
            <Button
              className={`player-control ext-player-btn ${infoVisible ? "is-on" : ""}`}
              aria-label={tr("ext.toggleVideoInfo")}
              aria-pressed={infoVisible}
              data-tooltip={infoVisible ? tr("ext.hideVideoInfo") : tr("ext.showVideoInfo")}
              onClick={() => toggleVideoInfoVisible()}
            >
              <IInfo size={18} />
            </Button>
          )}
          extraControls={(
            <Button
              className="player-control ext-player-btn ext-popout-trigger-btn is-on"
              aria-label={tr("ext.miniRestore")}
              data-tooltip={tr("ext.miniRestore")}
              onClick={handleHandback}
            >
              <IMiniPlayer size={18} />
            </Button>
          )}
        />
      </div>

      {toastMsg && (
        <div className="ext-popout-toast" role="status" aria-live="polite">
          {toastMsg}
        </div>
      )}

      {controlsLocked && (
        <PlaybackLock
          active
          onUnlock={() => {
            setControlsLocked(false);
            wakeFromUserActivity();
            showToast(tr("feed.unlocked"));
          }}
        />
      )}

      {platform !== "macos" && !fullscreen && <ResizeHandles />}
    </div>
  );
}
