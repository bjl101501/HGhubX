import { invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent,
} from "react";
import ResizeHandles from "../app/shell/ResizeHandles";
import { api, fmt, platform } from "../shared/api/api";
import type { PlayInfo, PlayQuality } from "../shared/api/types";
import { tr, useLocale } from "../shared/i18n";
import { readStorage, STORAGE_KEYS } from "../shared/storage/storage";
import type { EnhanceStrength, Toast } from "../shared/model/store";
import { Button } from "../shared/ui/ios/controls";
import {
  IBack, ICheck, IChevronDown, IChevronUp, IClose, IHeart, IHeartF, IInfo, ILink, IMinus, IPlayF, IStar, IStarF,
} from "../shared/ui/icons";
import {
  BufferingIndicator, createPlaybackClock, PlaybackLock, PlayerControls, VideoSurface, type VideoHandle,
} from "../features/playback";
import { usePlaybackQuality, useQuickLines } from "../features/playback/LandscapeGestureHud";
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
import { copyVideoUrl, resolveCopyableVideoUrl } from "./videoUrl";
import "./desktopExt.css";

const KeyboardShortcutsModal = lazy(() => import("../features/feed/KeyboardShortcutsModal"));

const KEY_SEEK_STEP_SECS = 5;
const VOLUME_KEY_STEP = 0.1;

type PopoutPrefs = {
  ambientGlow: boolean;
  balanceVolume: boolean;
  fsIdleSecs: number;
  idleControlsTransparency: number;
  enhanceMode: "off" | "detail";
  enhanceStrength: EnhanceStrength;
  swipeEp: boolean;
  preferHevc: boolean;
};

type InteractSyncPayload = {
  videoId: number;
  ep: number;
  liked: boolean;
  collected: boolean;
  isQuery?: boolean;
  error?: string;
};

type ExtractedStreams = {
  mainUrl: string;
  hevcUrl: string;
  qualities: PlayQuality[];
  fallbackUrl: string;
};

/** Bounded proportional UI scale matching standard screen sizes and upstream portrait dock. */
function computeExtUiScale(vw: number, vh: number): number {
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return 1;
  const raw = vw >= vh
    ? Math.min(vw / 920, vh / 520)
    : vw / 500;
  return Math.round(Math.max(0.76, Math.min(1.28, raw)) * 1000) / 1000;
}

function readPopoutPrefs(): PopoutPrefs {
  const defaults: PopoutPrefs = {
    ambientGlow: false,
    balanceVolume: false,
    fsIdleSecs: 3,
    idleControlsTransparency: 60,
    enhanceMode: "off",
    enhanceStrength: "standard",
    swipeEp: true,
    preferHevc: true,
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
      swipeEp: parsed.swipeEp !== false,
      preferHevc: parsed.preferHevc !== false,
    };
  } catch {
    return defaults;
  }
}

function extractStreamsFromPlayInfo(info: PlayInfo): ExtractedStreams {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const mainUrl = str(info.streams?.main) || str(info.video_url);
  const hevcUrl = str(info.streams?.hevc) || str(info.video_url_hevc);
  const qualities = Array.isArray(info.qualities) ? info.qualities : [];
  const firstQualityUrl = qualities.find((q) => typeof q?.url === "string" && q.url.trim())?.url?.trim() || "";
  return {
    mainUrl: mainUrl || firstQualityUrl,
    hevcUrl,
    qualities,
    fallbackUrl: mainUrl || hevcUrl || firstQualityUrl,
  };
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
  const [swipeEp, setSwipeEp] = useState<boolean>(() => readPopoutPrefs().swipeEp);
  const [preferHevc, setPreferHevc] = useState<boolean>(() => readPopoutPrefs().preferHevc);
  const [selectedQualityId, setSelectedQualityId] = useState<string | null>(null);
  const [liked, setLiked] = useState(false);
  const [collected, setCollected] = useState(false);
  const [likeCount, setLikeCount] = useState(0);
  const [collectCount, setCollectCount] = useState(0);
  const [likePending, setLikePending] = useState(false);
  const [collectPending, setCollectPending] = useState(false);
  const [heartBurst, setHeartBurst] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [controlsLocked, setControlsLocked] = useState(false);
  const [desktopScrubbing, setDesktopScrubbing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [toastMsg, setToastMsg] = useState("");
  const [uiScale, setUiScale] = useState<number>(() =>
    typeof window !== "undefined" ? computeExtUiScale(window.innerWidth, window.innerHeight) : 1,
  );

  const playerRootRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<VideoHandle | null>(null);
  const clock = useMemo(() => createPlaybackClock(), []);
  const toastTimerRef = useRef(0);
  const dragOriginRef = useRef<{ x: number; y: number; started: boolean } | null>(null);
  const suppressClickUntilRef = useRef(0);
  const wheelStateRef = useRef({ acc: 0, lastAt: 0, lockedUntil: 0, lockDir: 0 });
  const epReqSeqRef = useRef(0);
  const playCacheRef = useRef(new Map<string, ExtractedStreams>());
  const lastNonZeroVolRef = useRef(0.7);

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
  const swipeEpRef = useRef(swipeEp);
  swipeEpRef.current = swipeEp;
  const likedRef = useRef(liked);
  likedRef.current = liked;
  const collectedRef = useRef(collected);
  collectedRef.current = collected;
  const controlsLockedRef = useRef(controlsLocked);
  controlsLockedRef.current = controlsLocked;
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const shortcutsOpenRef = useRef(shortcutsOpen);
  shortcutsOpenRef.current = shortcutsOpen;
  const lastSyncMsRef = useRef(0);
  const lastHistoryMsRef = useRef(0);
  const handbackSentRef = useRef(false);
  const seekedInitialKeyRef = useRef("");

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(""), 1400);
  }, []);

  const toastAdapter = useCallback((msg: string, _icon?: Toast["icon"], _tag?: string) => {
    showToast(msg);
  }, [showToast]);

  useEffect(() => () => window.clearTimeout(toastTimerRef.current), []);

  // Dynamically scale controls, icons, metadata, and header within clean min/max bounds.
  useEffect(() => {
    let rafId = 0;
    const update = () => {
      rafId = 0;
      const next = computeExtUiScale(window.innerWidth, window.innerHeight);
      setUiScale((prev) => (Math.abs(prev - next) >= 0.004 ? next : prev));
    };
    const onResize = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(update);
    };
    update();
    window.addEventListener("resize", onResize);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResize);
    };
  }, []);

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
        const next = readPopoutPrefs();
        setPrefs(next);
        setSwipeEp(next.swipeEp);
        setPreferHevc(next.preferHevc);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const [mouseLeft, setMouseLeft] = useState(false);
  const mouseLeftRef = useRef(false);
  mouseLeftRef.current = mouseLeft;
  const idleSuspended = paused || waiting || !duration || Boolean(err) || controlsLocked || desktopScrubbing || menuOpen || shortcutsOpen;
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
    epReqSeqRef.current += 1;
    liveTimeRef.current = Math.max(0, next.startTime || 0);
    if (next.playUrl) {
      playCacheRef.current.set(`${next.lineEpoch}:${next.videoId}:${next.ep}`, {
        mainUrl: next.mainUrl || next.playUrl,
        hevcUrl: next.hevcUrl || "",
        qualities: next.qualities || [],
        fallbackUrl: next.playUrl,
      });
    }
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
    if (next.volume > 0.01) lastNonZeroVolRef.current = next.volume;
    const mediaEl = videoRef.current?.el();
    if (mediaEl) {
      mediaEl.volume = Math.max(0, Math.min(1, next.volume));
      mediaEl.muted = next.muted;
    }
    setRate(next.rate > 0 ? next.rate : 1);
    rateRef.current = next.rate > 0 ? next.rate : 1;
    setSwipeEp(next.swipeEp !== false);
    setPreferHevc(Boolean(next.preferHevc));
    setSelectedQualityId(next.selectedQualityId ?? null);
    setLiked(Boolean(next.liked));
    likedRef.current = Boolean(next.liked);
    setCollected(Boolean(next.collected));
    collectedRef.current = Boolean(next.collected);
    setLikeCount(Math.max(0, Number(next.likeCount) || 0));
    setCollectCount(Math.max(0, Number(next.collectCount) || 0));
    setLikePending(false);
    setCollectPending(false);
    clock.publish(Math.max(0, next.startTime || 0));
    wakeFromUserActivity();
  }, [clock, wakeFromUserActivity]);

  useEffect(() => {
    let alive = true;
    let unlistenSession: UnlistenFn | null = null;
    let unlistenResize: UnlistenFn | null = null;
    let unlistenInteract: UnlistenFn | null = null;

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

    void listen<InteractSyncPayload>("hg:ext-player-interact-state", (ev) => {
      const p = ev.payload;
      const cur = sessionRef.current;
      if (!alive || !p || !cur || p.videoId !== cur.videoId) return;
      const isQuery = Boolean(p.isQuery);
      if (p.ep === cur.ep) {
        if (likedRef.current !== Boolean(p.liked)) {
          if (!isQuery) {
            const delta = Boolean(p.liked) ? 1 : -1;
            setLikeCount((c) => Math.max(0, c + delta));
          }
          likedRef.current = Boolean(p.liked);
          setLiked(Boolean(p.liked));
        }
        setLikePending(false);
      }
      if (collectedRef.current !== Boolean(p.collected)) {
        if (!isQuery) {
          const delta = Boolean(p.collected) ? 1 : -1;
          setCollectCount((c) => Math.max(0, c + delta));
        }
        collectedRef.current = Boolean(p.collected);
        setCollected(Boolean(p.collected));
      }
      setCollectPending(false);
      if (p.error) {
        showToast(p.error);
      }
    })
      .then((fn) => {
        if (alive) unlistenInteract = fn;
        else fn();
      })
      .catch(() => {});

    let unlistenStop: (() => void) | null = null;
    void listen("hg:ext-player-stop", () => {
      const el = videoRef.current?.el();
      if (el) {
        el.muted = true;
        el.pause();
      }
      setPaused(true);
    })
      .then((fn) => {
        if (alive) unlistenStop = fn;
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
      unlistenInteract?.();
      unlistenStop?.();
    };
  }, [applyIncomingSession, showToast]);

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

  const handlePreferHevcChange = useCallback((next: boolean) => {
    setPreferHevc(next);
    void emit("hg:ext-player-pref", { preferHevc: next }).catch(() => {});
  }, []);

  const handleToggleSwipe = useCallback(() => {
    const next = !swipeEpRef.current;
    swipeEpRef.current = next;
    setSwipeEp(next);
    void emit("hg:ext-player-pref", { swipeEp: next }).catch(() => {});
    showToast(next ? tr("feed.verticalSwipeForEpisodesOn") : tr("feed.verticalSwipeForEpisodesOff"));
  }, [showToast]);

  const qualityScopeKey = session
    ? `ext-q:${session.openSeq ?? 0}:${session.lineEpoch}:${session.videoId}:${session.ep}:${retrySeq}`
    : "ext-q:none";

  const quality = usePlaybackQuality({
    kind: session?.kind ?? "video",
    scopeKey: qualityScopeKey,
    qualities: session?.qualities,
    mainUrl: session?.mainUrl || session?.playUrl || "",
    hevcUrl: session?.hevcUrl || "",
    preferHevc,
    setPreferHevc: handlePreferHevcChange,
    selectedQualityId,
    setSelectedQualityId,
    videoRef,
    toast: toastAdapter,
  });

  const effectivePlayUrl = quality.plan.url || session?.playUrl || "";

  const reloadCurrentAfterLineSwitch = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    playCacheRef.current.clear();
    void emit("hg:ext-player-line-switched", {}).catch(() => {});
    if (s.kind !== "video" || s.videoId <= 0) return;
    const elTime = videoRef.current?.el()?.currentTime;
    const resumeTime = elTime !== undefined && Number.isFinite(elTime) && elTime >= 0
      ? elTime
      : liveTimeRef.current;
    const wasPaused = pausedRef.current;
    setWaiting(true);
    setErr("");
    try {
      const info = await api.play(s.videoId, s.ep, true);
      const streams = extractStreamsFromPlayInfo(info);
      if (streams.fallbackUrl) {
        const nextEpoch = s.lineEpoch + 1;
        playCacheRef.current.set(`${nextEpoch}:${s.videoId}:${s.ep}`, streams);
        seekedInitialKeyRef.current = "";
        setSession((prev) => (prev ? {
          ...prev,
          lineEpoch: nextEpoch,
          rawPlayUrl: streams.fallbackUrl,
          playUrl: streams.fallbackUrl,
          mainUrl: streams.mainUrl,
          hevcUrl: streams.hevcUrl || undefined,
          qualities: streams.qualities.length ? streams.qualities : undefined,
          startTime: resumeTime,
          paused: wasPaused,
        } : prev));
        setRetrySeq((n) => n + 1);
      }
    } catch {
      setRetrySeq((n) => n + 1);
    }
  }, []);

  const quickLines = useQuickLines({
    enabled: Boolean(session && session.canLines !== false),
    capabilitiesLines: Boolean(session && session.canLines !== false),
    sourceRev: session?.sourceRev ?? "",
    lineEpoch: session?.lineEpoch ?? 0,
    onSwitched: () => { void reloadCurrentAfterLineSwitch(); },
    toast: toastAdapter,
  });

  // Pre-fetch next episode URL in background after playback starts so wheel switching feels instant.
  const prefetchNextEpisode = useCallback(() => {
    const s = sessionRef.current;
    if (!s || s.kind !== "video" || s.episodes.length <= 1) return;
    const curIdx = s.episodes.findIndex((e) => e.ep_num === s.ep);
    const nextItem = curIdx >= 0 ? s.episodes[curIdx + 1] : undefined;
    if (!nextItem) return;
    const cacheKey = `${s.lineEpoch}:${s.videoId}:${nextItem.ep_num}`;
    if (playCacheRef.current.has(cacheKey)) return;
    void api.play(s.videoId, nextItem.ep_num, false)
      .then((info) => {
        const streams = extractStreamsFromPlayInfo(info);
        if (streams.fallbackUrl) {
          playCacheRef.current.set(cacheKey, streams);
        }
      })
      .catch(() => {});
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

  /** Optimistic, non-blocking episode switch matching upstream Feed responsiveness. */
  const switchEpisode = useCallback((delta: -1 | 1) => {
    const s = sessionRef.current;
    if (!s || s.episodes.length <= 1) return;
    const curIdx = s.episodes.findIndex((e) => e.ep_num === s.ep);
    if (curIdx < 0) return;
    const nextEpItem = s.episodes[curIdx + delta];
    if (!nextEpItem) {
      showToast(delta < 0 ? tr("feed.alreadyAtTheFirstEpisode") : tr("feed.alreadyAtTheLastEpisode"));
      return;
    }

    reportHistoryToHost(liveTimeRef.current, durationRef.current, s.ep);
    const reqSeq = ++epReqSeqRef.current;
    const nextEp = nextEpItem.ep_num;
    const nextTitle = formatExtWindowTitle(s.title, nextEp, s.episodes.length);
    const cacheKey = `${s.lineEpoch}:${s.videoId}:${nextEp}`;
    const cached = playCacheRef.current.get(cacheKey);

    liveTimeRef.current = 0;
    durationRef.current = 0;
    clock.publish(0);
    setDuration(0);
    setErr("");
    setPaused(false);
    pausedRef.current = false;
    setWaiting(!cached);

    // Update target episode immediately so rapid consecutive wheel notches step smoothly 1 -> 2 -> 3.
    const immediateNext: ExtPlayerSessionPayload = {
      ...s,
      ep: nextEp,
      ...(cached ? {
        rawPlayUrl: cached.fallbackUrl,
        playUrl: cached.fallbackUrl,
        mainUrl: cached.mainUrl,
        hevcUrl: cached.hevcUrl || undefined,
        qualities: cached.qualities.length ? cached.qualities : undefined,
      } : {
        rawPlayUrl: "",
        playUrl: "",
        mainUrl: "",
        hevcUrl: undefined,
        qualities: undefined,
      }),
      startTime: 0,
      paused: false,
      duration: 0,
      windowTitle: nextTitle,
    };
    sessionRef.current = immediateNext;
    setSession(immediateNext);

    syncStateToHost(true, {
      ep: nextEp,
      timeSec: 0,
      duration: 0,
      paused: false,
      windowTitle: nextTitle,
    });
    void emit("hg:ext-player-interact", {
      action: "query",
      kind: s.kind,
      videoId: s.videoId,
      ep: nextEp,
    }).catch(() => {});
    showToast(tr("feed.ep2", nextEp, ` / ${s.episodes.length}`));

    if (cached) return;

    void api.play(s.videoId, nextEp, true)
      .then((info) => {
        if (epReqSeqRef.current !== reqSeq) return;
        const streams = extractStreamsFromPlayInfo(info);
        if (streams.fallbackUrl) {
          playCacheRef.current.set(cacheKey, streams);
          setSession((prev) => (prev && prev.videoId === s.videoId && prev.ep === nextEp ? {
            ...prev,
            rawPlayUrl: streams.fallbackUrl,
            playUrl: streams.fallbackUrl,
            mainUrl: streams.mainUrl,
            hevcUrl: streams.hevcUrl || undefined,
            qualities: streams.qualities.length ? streams.qualities : undefined,
          } : prev));
        } else {
          setWaiting(false);
          setErr(tr("feed.videoTemporarilyUnavailable"));
        }
      })
      .catch((error) => {
        if (epReqSeqRef.current !== reqSeq) return;
        setWaiting(false);
        setErr(error instanceof Error ? error.message : tr("feed.videoTemporarilyUnavailable"));
      });
  }, [clock, reportHistoryToHost, showToast, syncStateToHost]);

  const switchEpisodeRef = useRef(switchEpisode);
  switchEpisodeRef.current = switchEpisode;

  const hasSession = Boolean(session);

  // Native { passive: false } wheel episode switcher copied directly from upstream useFeedViewport.ts.
  // Mouse wheel switches episodes when swipeEp is enabled and never hijacks volume.
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el || !hasSession) return undefined;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      if (controlsLockedRef.current || menuOpenRef.current || shortcutsOpenRef.current) return;
      const cur = sessionRef.current;
      if (!cur || !swipeEpRef.current || cur.episodes.length <= 1) return;
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * (el.clientHeight || 600) : e.deltaY;
      const dx = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaMode === 2 ? e.deltaX * (el.clientWidth || 800) : e.deltaX;
      if (Math.abs(dy) <= Math.abs(dx)) return;
      e.preventDefault();
      const now = Date.now();
      const ws = wheelStateRef.current;
      const dir: -1 | 1 = dy > 0 ? 1 : -1;
      if (now - ws.lastAt > 180 || (ws.lockDir !== 0 && dir !== ws.lockDir)) {
        ws.acc = 0;
        ws.lockedUntil = 0;
        ws.lockDir = 0;
      }
      ws.lastAt = now;
      if (now < ws.lockedUntil) return;
      ws.acc += dy;
      if (Math.abs(ws.acc) < 36) return;
      ws.acc = 0;
      ws.lockedUntil = now + 260;
      ws.lockDir = dir;
      switchEpisodeRef.current(dir);
      wakeFromUserActivity();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [hasSession, wakeFromUserActivity]);

  const handleLike = useCallback(() => {
    const s = sessionRef.current;
    if (!s || s.videoId <= 0 || likePending) return;
    const next = !likedRef.current;
    likedRef.current = next;
    setLiked(next);
    setLikeCount((c) => Math.max(0, c + (next ? 1 : -1)));
    setLikePending(true);
    if (next) setHeartBurst((n) => n + 1);
    showToast(next ? tr("feed.addedToLikes") : tr("feed.removedFromLikes"));
    void emit("hg:ext-player-interact", {
      action: "like",
      kind: s.kind,
      videoId: s.videoId,
      ep: s.ep,
      on: next,
    }).catch(() => {
      setLikePending(false);
    });
  }, [likePending, showToast]);

  const handleFav = useCallback(() => {
    const s = sessionRef.current;
    if (!s || s.videoId <= 0 || collectPending) return;
    const next = !collectedRef.current;
    collectedRef.current = next;
    setCollected(next);
    setCollectCount((c) => Math.max(0, c + (next ? 1 : -1)));
    setCollectPending(true);
    showToast(next ? tr("feed.savedToFavorites") : tr("common.removedFromFavorites"));
    void emit("hg:ext-player-interact", {
      action: "collect",
      kind: s.kind,
      videoId: s.videoId,
      ep: s.ep,
      on: next,
      knownEpisodes: s.episodes.length,
    }).catch(() => {
      setCollectPending(false);
    });
  }, [collectPending, showToast]);

  const handleHandback = useCallback(() => {
    const s = sessionRef.current;
    if (!s || handbackSentRef.current) return;
    handbackSentRef.current = true;
    const mediaEl = videoRef.current?.el();
    const elTime = mediaEl?.currentTime;
    const curTime = elTime !== undefined && Number.isFinite(elTime) && elTime >= 0
      ? elTime
      : liveTimeRef.current;
    const wasPaused = pausedRef.current;
    const curDur = durationRef.current || s.duration || 0;
    // Silence and pause immediately before handback so zero double audio occurs during window switch.
    if (mediaEl) mediaEl.muted = true;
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
    const resolved = resolveCopyableVideoUrl(effectivePlayUrl || s.rawPlayUrl, s.playUrl);
    if (!resolved) {
      showToast(tr("ext.videoUrlUnavailable"));
      return;
    }
    const ok = await copyVideoUrl(resolved, undefined, { silent: true });
    if (ok) {
      setCopiedUrl(true);
      showToast(tr("ext.videoUrlCopied"));
      window.setTimeout(() => setCopiedUrl(false), 1600);
    } else {
      showToast(tr("ext.videoUrlCopyFailed"));
    }
  }, [effectivePlayUrl, showToast]);

  const handleOpenDownload = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    void invoke("ext_player_open_download", {
      payload: {
        videoId: s.videoId,
        title: s.title,
        currentEp: s.ep,
        currentStreamUrl: effectivePlayUrl || s.rawPlayUrl || s.playUrl,
        episodes: s.episodes,
        preferHevc,
        preferQuality: quality.plan.active?.label ?? s.qualityLabel,
      },
    }).catch(() => {});
  }, [effectivePlayUrl, preferHevc, quality.plan.active?.label]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    let nextVol = volumeRef.current;
    if (!next && nextVol <= 0.01) {
      nextVol = lastNonZeroVolRef.current || 0.7;
      volumeRef.current = nextVol;
      setVolume(nextVol);
    }
    syncStateToHost(true, { muted: next, volume: nextVol });
    showToast(next ? tr("common.mute") : tr("feed.unmute"));
  }, [showToast, syncStateToHost]);

  const changeVolume = useCallback((nextRaw: number, notify = false) => {
    const next = Math.max(0, Math.min(1, Math.round(nextRaw * 100) / 100));
    volumeRef.current = next;
    setVolume(next);
    if (next > 0.01) lastNonZeroVolRef.current = next;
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
      if (e.ctrlKey || e.metaKey || e.altKey || controlsLocked || shortcutsOpen || menuOpen) return;
      if (target?.closest?.('[role="menu"], [role="dialog"]')) return;
      const key = e.key;
      if (key === "?" && !e.repeat) {
        e.preventDefault();
        setShortcutsOpen(true);
        wakeFromUserActivity();
        return;
      }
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
        if (e.shiftKey) {
          changeVolume(volumeRef.current + VOLUME_KEY_STEP, true);
        } else if ((sessionRef.current?.episodes.length ?? 0) > 1) {
          switchEpisodeRef.current(-1);
        }
        wakeFromUserActivity();
      } else if (key === "ArrowDown") {
        e.preventDefault();
        if (e.shiftKey) {
          changeVolume(volumeRef.current - VOLUME_KEY_STEP, true);
        } else if ((sessionRef.current?.episodes.length ?? 0) > 1) {
          switchEpisodeRef.current(1);
        }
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
      } else if ((key === "l" || key === "L") && !e.repeat) {
        e.preventDefault();
        handleLike();
        wakeFromUserActivity();
      } else if ((key === "s" || key === "S") && !e.repeat) {
        e.preventDefault();
        handleFav();
        wakeFromUserActivity();
      } else if (key === "[" || key === "]" || key === "<" || key === ">") {
        e.preventDefault();
        const next = stepPlaybackRate(rateRef.current, key === "]" || key === ">" ? 1 : -1);
        changeRate(next, true);
        wakeFromUserActivity();
      } else if (key === "Escape" && fullscreen) {
        e.preventDefault();
        void handleToggleFullscreen();
      }
    };
    const onBlur = () => {
      dragOriginRef.current = null;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [
    changeRate, changeVolume, controlsLocked, fullscreen, handleFav, handleLike, handleReplay,
    handleSeek, handleToggleFullscreen, handleTogglePin, menuOpen, shortcutsOpen, showToast,
    toggleMute, wakeFromUserActivity,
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
      suppressClickUntilRef.current = Date.now() + 260;
      void getCurrentWindow().startDragging().catch(() => {});
    }
  }, []);

  const handleStagePointerEnd = useCallback(() => {
    dragOriginRef.current = null;
  }, []);

  const pictureEnhancement = useMemo(
    () => ({ enabled: prefs.enhanceMode === "detail", strength: prefs.enhanceStrength }),
    [prefs.enhanceMode, prefs.enhanceStrength],
  );

  if (!session) {
    return (
      <div
        className="hg-player-ui fixed inset-0 overflow-hidden bg-black player-root player-surface ext-popout-surface"
        style={{ "--ext-ui-scale": String(uiScale) } as CSSProperties}
      >
        {platform !== "macos" && <ResizeHandles />}
      </div>
    );
  }

  const epIdx = session.episodes.findIndex((e) => e.ep_num === session.ep);
  const canPrev = session.episodes.length > 1 && epIdx > 0;
  const canNext = session.episodes.length > 1 && epIdx >= 0 && epIdx < session.episodes.length - 1;
  const streamKey = `ext-popout:${session.openSeq ?? 0}:${session.lineEpoch}:${session.videoId}:${session.ep}:${retrySeq}`;
  const pinShortcutLabel = platform === "macos" ? "⌘+Shift+P" : "Ctrl+Shift+P";
  const rootStyle: CSSProperties = {
    ...(stageProps.style || {}),
    "--ext-ui-scale": String(uiScale),
  } as CSSProperties;

  return (
    <div
      ref={playerRootRef}
      className={`hg-player-ui fixed inset-0 overflow-hidden bg-black player-root player-surface ext-popout-surface ${controlsLocked ? "is-locked" : ""} ${chromeIdle && !controlsLocked ? "is-idle" : ""}`}
      data-scrubbing={desktopScrubbing ? "true" : undefined}
      {...stageProps}
      style={rootStyle}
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
        if (!pausedRef.current && !desktopScrubbing && !menuOpen && !shortcutsOpen && !controlsLocked && !waiting && !err) {
          mouseLeftRef.current = true;
          setMouseLeft(true);
        }
      }}
    >
      <div className="absolute inset-0" inert={controlsLocked}>
        <div
          ref={surfaceRef}
          data-playback-surface=""
          className="absolute inset-0"
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerEnd}
          onPointerCancel={handleStagePointerEnd}
          onDoubleClick={() => { void handleToggleFullscreen(); }}
        >
          <VideoSurface
            ref={videoRef}
            src={effectivePlayUrl}
            poster={session.coverUrl}
            autoPlay={!session.paused}
            active
            reportPortraitDock={false}
            ambientGlow={prefs.ambientGlow}
            balanceVolume={prefs.balanceVolume}
            hlsLevel={quality.plan.hlsLevel}
            onHlsLevelsChange={quality.setHlsLevels}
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
              if (Date.now() < suppressClickUntilRef.current) {
                suppressClickUntilRef.current = 0;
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
              prefetchNextEpisode();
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
              if (quality.tryFallback()) return;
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
              if (canNext) switchEpisode(1);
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

        {/* 右侧操作栏：完整复用原版 .desktop-social（选集箭头、复制地址、下载、点赞、收藏） */}
        <div className="absolute z-20 flex flex-col items-center desktop-social">
          {session.episodes.length > 1 && (
            <div className="desktop-browse-inline">
              <Button
                onClick={() => switchEpisode(-1)}
                disabled={!canPrev}
                aria-label={tr("ext.miniPrevEp")}
                data-tooltip={tr("ext.miniPrevEp")}
              >
                <IChevronUp size={19} strokeWidth={1.8} />
              </Button>
              <Button
                onClick={() => switchEpisode(1)}
                disabled={!canNext}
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

          <Button
            type="button"
            onClick={handleLike}
            disabled={likePending}
            aria-busy={likePending}
            aria-label={tr("common.likes")}
            aria-pressed={liked}
            data-tooltip={`${tr("common.likes")} L`}
            className="flex flex-col items-center gap-1 pressable ext-social-btn"
          >
            <span key={heartBurst} className={heartBurst ? "a-pop" : ""}>
              {liked ? <IHeartF size={30} className="text-neon" /> : <IHeart size={30} className="text-white tsh" />}
            </span>
            <span className="text-[12px] text-white/90 tabular-nums">{fmt(likeCount)}</span>
          </Button>

          <Button
            type="button"
            onClick={handleFav}
            disabled={collectPending}
            aria-busy={collectPending}
            aria-label={tr("common.favorites")}
            aria-pressed={collected}
            data-tooltip={`${tr("common.favorites")} S`}
            className="flex flex-col items-center gap-1 pressable ext-social-btn"
          >
            {collected ? <IStarF size={27} className="hg-gold" /> : <IStar size={27} className="hg-ink hg-ov-shadow" />}
            <span className="text-[12px] text-white/90 tabular-nums">{fmt(collectCount)}</span>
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
              className="ext-popout-center-play rounded-full flex items-center justify-center pointer-events-auto pressable"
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

        {/* 直接复用原版桌面控制条 PlayerControls（单行不换行，完整支持滚轮切集、画质、线路、倍速、音量、锁屏、快捷键、视频信息、小窗归还、全屏） */}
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
          nextDisabled={!canNext}
          nextTitle={tr("ext.miniNextEp")}
          swipeEp={swipeEp}
          preferHevc={preferHevc}
          qualityOptions={quality.plan.options}
          activeQuality={quality.plan.active}
          qualityMode={quality.plan.mode}
          qualityPillLabel={quality.plan.pillLabel}
          onSelectQuality={quality.plan.canSwitch ? quality.onSelectQuality : undefined}
          onToggleQuality={!quality.plan.options.length && Boolean(session.hevcUrl) ? () => {
            const next = !preferHevc;
            handlePreferHevcChange(next);
            showToast(next ? tr("feed.switchedToHdHevc") : tr("feed.switchedBackToStandardQuality"));
          } : undefined}
          quickLines={quickLines}
          onMenuOpenChange={setMenuOpen}
          onToggleSwipe={handleToggleSwipe}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onToggle={() => videoRef.current?.toggle()}
          onSeek={handleSeek}
          onScrubbingChange={setDesktopScrubbing}
          onRate={(r) => changeRate(r, false)}
          onMute={toggleMute}
          onVolume={(v) => changeVolume(v, false)}
          onLock={() => setControlsLocked(true)}
          onFullscreen={() => void handleToggleFullscreen()}
          onReplay={handleReplay}
          onNext={session.episodes.length > 1 ? () => switchEpisode(1) : undefined}
          leftExtraControls={(
            <DesktopSeekStepButtons
              clock={clock}
              duration={duration}
              disabled={!effectivePlayUrl}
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

      {shortcutsOpen && (
        <Suspense fallback={null}>
          <KeyboardShortcutsModal
            open={shortcutsOpen}
            onClose={() => setShortcutsOpen(false)}
            isDesktop
            mode="context"
            kind={session.kind}
            hasVideoUrl={Boolean(effectivePlayUrl)}
            canPlay
            canSearch={Boolean(session.canSearch)}
            canComments={Boolean(session.canComments)}
            canEpisodes={Boolean(session.canEpisodes)}
          />
        </Suspense>
      )}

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
