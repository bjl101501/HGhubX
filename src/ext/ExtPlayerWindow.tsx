import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { api } from "../shared/api/api";
import { tr, useLocale } from "../shared/i18n";
import {
  ICheck, IChevL, IChevR, ICompress, IExpand, ILink, IPauseF, IPlayF, IVol, IVolMute,
} from "../shared/ui/icons";
import {
  createPlaybackClock, PlaybackProgress, PlaybackTime, VideoSurface, type VideoHandle,
} from "../features/playback";
import { IDownload, IMiniPlayer, IPin } from "./icons";
import {
  formatExtWindowTitle,
  setPopoutPinned,
  toggleAutoMiniEnabled,
  useAutoMiniEnabled,
  usePopoutPinned,
  type ExtPlayerSessionPayload,
} from "./miniPlayerStore";
import { copyVideoUrl } from "./videoUrl";
import "./desktopExt.css";

const RATES = [1, 1.25, 1.5, 2] as const;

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
  const autoMini = useAutoMiniEnabled();
  const pinned = usePopoutPinned();

  const [session, setSession] = useState<ExtPlayerSessionPayload | null>(null);
  const [paused, setPaused] = useState(false);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [epLoading, setEpLoading] = useState(false);
  const [scrubPct, setScrubPct] = useState<number | null>(null);
  const [chromeVisible, setChromeVisible] = useState(true);

  const videoRef = useRef<VideoHandle | null>(null);
  const clock = useMemo(() => createPlaybackClock(), []);
  const scrubTrackRef = useRef<HTMLDivElement | null>(null);
  const hoverControlsRef = useRef(false);
  const idleTimerRef = useRef(0);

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

  const applyIncomingSession = useCallback((next: ExtPlayerSessionPayload | null) => {
    if (!next) return;
    handbackSentRef.current = false;
    seekedInitialKeyRef.current = "";
    liveTimeRef.current = Math.max(0, next.startTime || 0);
    setSession(next);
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
  }, [clock]);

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

  const wakeChrome = useCallback(() => {
    setChromeVisible(true);
    window.clearTimeout(idleTimerRef.current);
    idleTimerRef.current = window.setTimeout(() => {
      if (!pausedRef.current && !hoverControlsRef.current) {
        setChromeVisible(false);
      }
    }, 2600);
  }, []);

  useEffect(() => {
    if (paused || scrubPct !== null) {
      window.clearTimeout(idleTimerRef.current);
      setChromeVisible(true);
    } else {
      wakeChrome();
    }
    return () => window.clearTimeout(idleTimerRef.current);
  }, [paused, scrubPct, wakeChrome]);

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

  const switchEpisode = useCallback(async (delta: -1 | 1) => {
    const s = sessionRef.current;
    if (!s || epLoading || s.episodes.length <= 1) return;
    const curIdx = s.episodes.findIndex((e) => e.ep_num === s.ep);
    if (curIdx < 0) return;
    const nextEpItem = s.episodes[curIdx + delta];
    if (!nextEpItem) return;

    reportHistoryToHost(liveTimeRef.current, durationRef.current, s.ep);
    setEpLoading(true);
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
      }
    } finally {
      setEpLoading(false);
    }
  }, [clock, epLoading, reportHistoryToHost, syncStateToHost]);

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

  const handleTogglePin = useCallback(async () => {
    const next = !pinned;
    try {
      await getCurrentWindow().setAlwaysOnTop(next);
      setPopoutPinned(next);
    } catch {
      // Ignore desktop window manager failures.
    }
  }, [pinned]);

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
      window.setTimeout(() => setCopiedUrl(false), 1600);
    }
  }, []);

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
  }, [syncStateToHost]);

  const changeVolume = useCallback((nextRaw: number) => {
    const next = Math.max(0, Math.min(1, nextRaw));
    volumeRef.current = next;
    setVolume(next);
    if (next > 0 && mutedRef.current) {
      mutedRef.current = false;
      setMuted(false);
    }
    syncStateToHost(true, { volume: next, muted: mutedRef.current });
  }, [syncStateToHost]);

  const cycleRate = useCallback(() => {
    const cur = rateRef.current;
    const idx = RATES.findIndex((r) => Math.abs(r - cur) < 0.01);
    const next = RATES[(idx + 1) % RATES.length];
    rateRef.current = next;
    setRate(next);
    syncStateToHost(true, { rate: next });
  }, [syncStateToHost]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const key = e.key;
      if (key === " " || key === "k" || key === "K") {
        e.preventDefault();
        videoRef.current?.toggle();
        wakeChrome();
      } else if (key === "ArrowLeft") {
        e.preventDefault();
        const t = Math.max(0, liveTimeRef.current - 5);
        videoRef.current?.seek(t, "ext_key");
        liveTimeRef.current = t;
        clock.publish(t);
        syncStateToHost(true, { timeSec: t });
        wakeChrome();
      } else if (key === "ArrowRight") {
        e.preventDefault();
        const maxD = durationRef.current > 0 ? durationRef.current : liveTimeRef.current + 5;
        const t = Math.min(maxD, liveTimeRef.current + 5);
        videoRef.current?.seek(t, "ext_key");
        liveTimeRef.current = t;
        clock.publish(t);
        syncStateToHost(true, { timeSec: t });
        wakeChrome();
      } else if (key === "ArrowUp") {
        e.preventDefault();
        changeVolume(volumeRef.current + 0.1);
        wakeChrome();
      } else if (key === "ArrowDown") {
        e.preventDefault();
        changeVolume(volumeRef.current - 0.1);
        wakeChrome();
      } else if (key === "m" || key === "M") {
        e.preventDefault();
        toggleMute();
        wakeChrome();
      } else if (key === "f" || key === "F") {
        e.preventDefault();
        void handleToggleFullscreen();
      } else if (key === "Escape" && fullscreen) {
        e.preventDefault();
        void handleToggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [changeVolume, clock, fullscreen, handleToggleFullscreen, syncStateToHost, toggleMute, wakeChrome]);

  const ratioFromPointer = (clientX: number): number => {
    const el = scrubTrackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const onScrubDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (duration <= 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setScrubPct(ratioFromPointer(e.clientX));
  };

  const onScrubMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubPct === null) return;
    setScrubPct(ratioFromPointer(e.clientX));
  };

  const onScrubUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubPct === null) return;
    const pct = ratioFromPointer(e.clientX);
    setScrubPct(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const targetSec = pct * duration;
    videoRef.current?.seek(targetSec, "ext_popout_scrub");
    liveTimeRef.current = targetSec;
    clock.publish(targetSec);
    syncStateToHost(true, { timeSec: targetSec });
  };

  if (!session) {
    return <div className="ext-popout-root" />;
  }

  const epIdx = session.episodes.findIndex((e) => e.ep_num === session.ep);
  const canPrev = session.episodes.length > 1 && epIdx > 0;
  const canNext = session.episodes.length > 1 && epIdx >= 0 && epIdx < session.episodes.length - 1;
  const streamKey = `ext-popout:${session.openSeq ?? 0}:${session.lineEpoch}:${session.videoId}:${session.ep}`;

  return (
    <main
      className={`ext-popout-root ${chromeVisible ? "is-chrome-visible" : ""} ${paused ? "is-paused" : ""} ${scrubPct !== null ? "is-scrubbing" : ""}`}
      onMouseMove={wakeChrome}
      onPointerDown={wakeChrome}
      onMouseLeave={() => {
        if (!pausedRef.current && scrubPct === null) {
          hoverControlsRef.current = false;
          setChromeVisible(false);
        }
      }}
    >
      <div
        className="ext-popout-video-stage"
        onDoubleClick={() => { void handleToggleFullscreen(); }}
      >
        <VideoSurface
          ref={videoRef}
          src={session.playUrl}
          poster={session.coverUrl}
          autoPlay={!session.paused}
          active
          reportPortraitDock={false}
          muted={muted}
          volume={volume}
          rate={rate}
          fit="contain"
          initialStartTime={session.startTime}
          initialStartKey={streamKey}
          initialStartDuration={session.duration}
          measurementKey={streamKey}
          streamKey={streamKey}
          onClick={() => videoRef.current?.toggle()}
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
            syncStateToHost(true, { paused: false });
          }}
          onPause={() => {
            pausedRef.current = true;
            setPaused(true);
            syncStateToHost(true, { paused: true });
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

        {paused && (
          <div className="ext-popout-center-play">
            <button
              type="button"
              aria-label={tr("common.play")}
              onClick={() => videoRef.current?.play("ext_popout_center")}
            >
              <IPlayF size={26} className="ml-0.5" />
            </button>
          </div>
        )}

        <div className="ext-popout-chrome">
          <div
            className="ext-popout-topbar"
            data-tauri-drag-region
            onMouseEnter={() => { hoverControlsRef.current = true; }}
            onMouseLeave={() => { hoverControlsRef.current = false; }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <div className="ext-popout-top-left" data-tauri-drag-region>
              {session.episodes.length > 1 && epIdx >= 0 && (
                <span className="ext-popout-ep-pill">
                  {tr("ext.epProgressShort", epIdx + 1, session.episodes.length)}
                </span>
              )}
            </div>
            <div className="ext-popout-top-actions">
              <button
                type="button"
                className={`ext-popout-btn ${pinned ? "is-active" : ""}`}
                title={pinned ? tr("ext.popoutPinnedOn") : tr("ext.popoutPinnedOff")}
                aria-label={tr("ext.popoutPinnedToggle")}
                aria-pressed={pinned}
                onClick={() => void handleTogglePin()}
              >
                <IPin size={16} />
              </button>
              <button
                type="button"
                className={`ext-popout-btn ${autoMini ? "is-active" : ""}`}
                title={autoMini ? tr("ext.autoMiniOn") : tr("ext.autoMiniOff")}
                aria-label={tr("ext.autoMiniToggle")}
                aria-pressed={autoMini}
                onClick={() => toggleAutoMiniEnabled()}
              >
                <IMiniPlayer size={16} />
              </button>
              <button
                type="button"
                className="ext-popout-btn ext-popout-restore-btn"
                title={tr("ext.miniRestore")}
                aria-label={tr("ext.miniRestore")}
                onClick={handleHandback}
              >
                <IExpand size={15} />
                <span className="ext-popout-restore-label">{tr("ext.miniRestoreShort")}</span>
              </button>
            </div>
          </div>

          <div
            className="ext-popout-bottom"
            onMouseEnter={() => { hoverControlsRef.current = true; }}
            onMouseLeave={() => { hoverControlsRef.current = false; }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <div
              ref={scrubTrackRef}
              className="ext-popout-scrub"
              onPointerDown={onScrubDown}
              onPointerMove={onScrubMove}
              onPointerUp={onScrubUp}
              onPointerCancel={onScrubUp}
            >
              <div className="ext-popout-scrub-track">
                <PlaybackProgress
                  clock={clock}
                  duration={duration}
                  preview={scrubPct}
                  className="h-full rounded-full"
                  style={{ background: "var(--accent, #ff3b5c)" }}
                />
              </div>
            </div>

            <div className="ext-popout-controls-row">
              <div className="ext-popout-controls-left">
                <button
                  type="button"
                  className="ext-popout-btn"
                  title={paused ? tr("common.play") : tr("common.pause")}
                  aria-label={paused ? tr("common.play") : tr("common.pause")}
                  onClick={() => videoRef.current?.toggle()}
                >
                  {paused ? <IPlayF size={15} /> : <IPauseF size={15} />}
                </button>
                {session.episodes.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="ext-popout-btn"
                      disabled={!canPrev || epLoading}
                      title={tr("ext.miniPrevEp")}
                      aria-label={tr("ext.miniPrevEp")}
                      onClick={() => void switchEpisode(-1)}
                    >
                      <IChevL size={16} />
                    </button>
                    <button
                      type="button"
                      className="ext-popout-btn"
                      disabled={!canNext || epLoading}
                      title={tr("ext.miniNextEp")}
                      aria-label={tr("ext.miniNextEp")}
                      onClick={() => void switchEpisode(1)}
                    >
                      <IChevR size={16} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="ext-popout-btn"
                  title={muted ? tr("feed.unmute") : tr("common.mute")}
                  aria-label={muted ? tr("feed.unmute") : tr("common.mute")}
                  onClick={toggleMute}
                >
                  {muted || volume === 0 ? <IVolMute size={16} /> : <IVol size={16} />}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  aria-label={tr("ext.popoutVolume")}
                  className="ext-popout-vol-slider"
                  onChange={(e) => changeVolume(Number(e.target.value))}
                />
                <PlaybackTime clock={clock} duration={duration} className="ext-popout-time" />
              </div>

              <div className="ext-popout-controls-right">
                <button
                  type="button"
                  className="ext-popout-btn ext-popout-rate-btn"
                  title={tr("ext.popoutRate")}
                  aria-label={tr("ext.popoutRate")}
                  onClick={cycleRate}
                >
                  <span>{`${rate}x`}</span>
                </button>
                <button
                  type="button"
                  className={`ext-popout-btn ${copiedUrl ? "is-copied" : ""}`}
                  title={tr("ext.copyVideoUrl")}
                  aria-label={tr("ext.copyVideoUrl")}
                  onClick={() => void handleCopyUrl()}
                >
                  {copiedUrl ? <ICheck size={16} /> : <ILink size={16} />}
                </button>
                <button
                  type="button"
                  className="ext-popout-btn"
                  title={tr("ext.downloadVideo")}
                  aria-label={tr("ext.downloadVideo")}
                  onClick={handleOpenDownload}
                >
                  <IDownload size={16} />
                </button>
                <button
                  type="button"
                  className="ext-popout-btn"
                  title={fullscreen ? tr("ext.popoutExitFullscreen") : tr("ext.popoutFullscreen")}
                  aria-label={fullscreen ? tr("ext.popoutExitFullscreen") : tr("ext.popoutFullscreen")}
                  onClick={() => void handleToggleFullscreen()}
                >
                  {fullscreen ? <ICompress size={15} /> : <IExpand size={15} />}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
