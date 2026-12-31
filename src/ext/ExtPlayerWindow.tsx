import { invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent,
} from "react";
import ResizeHandles from "../app/shell/ResizeHandles";
import { api, fmt, platform } from "../shared/api/api";
import type { Detail, Episode, PlayDanmakuSource, PlayInfo, PlayQuality } from "../shared/api/types";
import { tr, useLocale } from "../shared/i18n";
import { episodeDisplayTitle } from "../shared/lib/episodeDisplay";
import { normalizePlaybackRate } from "../shared/lib/playbackRates";
import {
  consumeSleepTimerEpisodeEnd,
  SLEEP_TIMER_FIRED_EVENT,
  SLEEP_TIMER_WARN_EVENT,
  type SleepTimerFiredDetail,
  type SleepTimerWarnDetail,
} from "../shared/model/sleepTimer";
import { readStorage, STORAGE_KEYS } from "../shared/storage/storage";
import {
  ACTION_TOAST_SLOT, showToast as publishAppToast, type EnhanceStrength, type NavBucket, type Toast,
} from "../shared/model/store";
import { getNativeEngineSnapshot, probeNativeCapabilities } from "../features/playback/native/engine";

// Kick off native capability probe at module evaluation time so it settles before React finishes mounting.
const EAGER_NATIVE_PROBE = typeof window !== "undefined" ? probeNativeCapabilities() : null;
import { Button } from "../shared/ui/ios/controls";
import {
  IBack, ICheck, IChevronDown, IChevronUp, IClose, IHeart, IHeartF, IInfo, ILink, IMinus, IPin, IPinF, IPlayF, IStar, IStarF,
} from "../shared/ui/icons";
import { ToastHost } from "../shared/ui/ui";
import {
  BufferingIndicator, createPlaybackClock, PlaybackLock, PlayerControls, VideoSurface, type VideoHandle,
} from "../features/playback";
import { useVideoFit } from "../features/playback/videoFit";
import { usePlaybackQuality, useQuickLines } from "../features/playback/LandscapeGestureHud";
import { stepPlaybackRate } from "../features/playback/playbackRates";
import { useDanmakuSession } from "../features/danmaku/useDanmakuSession";
import { getDanmakuConfig, updateDanmakuConfig, type DanmakuConfig } from "../features/danmaku/danmakuStore";
import { useFsIdle } from "../features/feed/fsIdle";
import { DesktopSeekStepButtons } from "./DesktopPlayerExtControls";
import { buildDownloadQualityOptions } from "./downloadStore";
import { IDownload, IMiniPlayer } from "./icons";
import {
  formatExtWindowTitle,
  setPopoutPinned,
  usePopoutPinned,
  type ExtPlayerSessionPayload,
} from "./miniPlayerStore";
import { toggleVideoInfoVisible, useVideoInfoVisible } from "./videoInfoStore";
import { copyVideoUrl } from "./videoUrl";
import "./desktopExt.css";

const KeyboardShortcutsModal = lazy(() => import("../features/feed/KeyboardShortcutsModal"));
const DanmakuQuickPanel = lazy(() => import("../features/danmaku/DanmakuQuickPanel").then((m) => ({ default: m.DanmakuQuickPanel })));

const KEY_SEEK_STEP_SECS = 5;
const VOLUME_KEY_STEP = 0.1;
const MAX_PLAY_CACHE_ENTRIES = 16;
const MAX_DETAIL_CACHE_ENTRIES = 16;

function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

type PopoutPrefs = {
  ambientGlow: boolean;
  balanceVolume: boolean;
  fsIdleSecs: number;
  idleControlsTransparency: number;
  enhanceMode: "off" | "detail";
  enhanceStrength: EnhanceStrength;
  swipeEp: boolean;
  preferHevc: boolean;
  playbackRate: number;
};

type InteractSyncPayload = {
  videoId: number;
  ep: number;
  liked: boolean;
  collected: boolean;
  isQuery?: boolean;
  error?: string;
};

type LoadVideoEventPayload = {
  videoId: number;
  ep?: number;
  startTime?: number;
  title?: string;
  feedVideoIds?: number[];
  originKind?: "home" | "detail";
  originBucket?: NavBucket;
};

type DeckSyncPayload = {
  originKind: "home" | "detail";
  videoIds: number[];
};

type HydratedMediaPayload = {
  videoId: number;
  ep: number;
  lineEpoch: number;
  title?: string | null;
  windowTitle?: string | null;
  author?: string | null;
  desc?: string | null;
  score?: number | null;
  coverUrl?: string | null;
  episodes?: Episode[] | null;
  rawPlayUrl?: string | null;
  playUrl?: string | null;
  mainUrl?: string | null;
  hevcUrl?: string | null;
  qualities?: PlayQuality[] | null;
  danmaku?: PlayDanmakuSource | null;
  liked?: boolean | null;
  collected?: boolean | null;
  likeCount?: number | null;
  collectCount?: number | null;
  failedError?: string | null;
};

type ExtractedStreams = {
  mainUrl: string;
  hevcUrl: string;
  qualities: PlayQuality[];
  fallbackUrl: string;
  danmaku?: PlayDanmakuSource;
};

/** Bounded proportional UI scale: always constrained horizontally by vw so portrait bars never overflow. */
function computeExtUiScale(vw: number, vh: number): number {
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return 1;
  const raw = Math.min(vw / 900, vh / 520);
  return Math.round(Math.max(0.78, Math.min(1.22, raw)) * 1000) / 1000;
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
    playbackRate: 1,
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
      playbackRate: normalizePlaybackRate(parsed.playbackRate, defaults.playbackRate),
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
    danmaku: info.danmaku,
  };
}

export default function ExtPlayerWindow() {
  useLocale();
  const pinned = usePopoutPinned();
  const infoVisible = useVideoInfoVisible();

  const [prefs, setPrefs] = useState<PopoutPrefs>(readPopoutPrefs);
  const [nativeProbed, setNativeProbed] = useState<boolean>(() => getNativeEngineSnapshot().probed);
  const [session, setSession] = useState<ExtPlayerSessionPayload | null>(null);
  const [paused, setPaused] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [err, setErr] = useState("");
  const [retrySeq, setRetrySeq] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState<number>(() => readPopoutPrefs().playbackRate);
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
  const [volPopoverOpen, setVolPopoverOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [danmakuOpen, setDanmakuOpen] = useState(false);
  const [playingKey, setPlayingKey] = useState("");
  const [activePlayDanmaku, setActivePlayDanmaku] = useState<PlayDanmakuSource | undefined>(undefined);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [feedVideoIds, setFeedVideoIds] = useState<number[]>([]);
  const [uiScale, setUiScale] = useState<number>(() =>
    typeof window !== "undefined" ? computeExtUiScale(window.innerWidth, window.innerHeight) : 1,
  );
  const [isPortraitViewport, setIsPortraitViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerHeight > window.innerWidth : false,
  );

  const playerRootRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<VideoHandle | null>(null);
  const clock = useMemo(() => createPlaybackClock(), []);
  const dragOriginRef = useRef<{ x: number; y: number; started: boolean } | null>(null);
  const suppressClickUntilRef = useRef(0);
  const wheelStateRef = useRef({ acc: 0, lastAt: 0, lockedUntil: 0, lockDir: 0 });
  const epReqSeqRef = useRef(0);
  const videoReqSeqRef = useRef(0);
  const playCacheRef = useRef(new Map<string, ExtractedStreams>());
  const detailCacheRef = useRef(new Map<string, Detail>());
  const lastNonZeroVolRef = useRef(0.7);
  const selfPrefWriteUntilRef = useRef(0);
  const lastNeedMoreMsRef = useRef(0);
  const volCloseTimerRef = useRef<number | null>(null);
  const volDraggingRef = useRef(false);

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const feedVideoIdsRef = useRef(feedVideoIds);
  feedVideoIdsRef.current = feedVideoIds;
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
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
  const danmakuOpenRef = useRef(danmakuOpen);
  danmakuOpenRef.current = danmakuOpen;
  const lastSyncMsRef = useRef(0);
  const lastHistoryMsRef = useRef(0);
  const handbackSentRef = useRef(false);
  const seekedInitialKeyRef = useRef("");
  const lastResizedKeyRef = useRef("");

  const showToast = useCallback((msg: string, icon: Toast["icon"] = "info", tag: string = ACTION_TOAST_SLOT) => {
    publishAppToast(msg, icon, tag);
  }, []);

  const toastAdapter = useCallback((msg: string, icon?: Toast["icon"], tag?: string) => {
    publishAppToast(msg, icon ?? "info", tag ?? ACTION_TOAST_SLOT);
  }, []);

  // Probe native libmpv capability before mounting VideoSurface so the standalone window
  // never boots hls.js + Web Worker + MSE only to tear it down 20ms later for NativeSurface.
  useEffect(() => {
    if (getNativeEngineSnapshot().probed) {
      setNativeProbed(true);
      return undefined;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      setNativeProbed(true);
    };
    const timer = window.setTimeout(finish, 180);
    void (EAGER_NATIVE_PROBE ?? probeNativeCapabilities()).finally(() => {
      window.clearTimeout(timer);
      finish();
    });
    return () => {
      settled = true;
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    const onWarn = (event: Event) => {
      const detail = (event as CustomEvent<SleepTimerWarnDetail>).detail;
      if (!detail) return;
      const msg = detail.action === "exit"
        ? tr("sleepTimer.warningExit", detail.seconds)
        : detail.action === "background"
          ? tr("sleepTimer.warningBackground", detail.seconds)
          : tr("sleepTimer.warningPause", detail.seconds);
      publishAppToast(msg, "info", "sleep-timer");
    };
    const onFired = (event: Event) => {
      const detail = (event as CustomEvent<SleepTimerFiredDetail>).detail;
      const action = detail?.action ?? "pause";
      const msg = action === "exit"
        ? tr("sleepTimer.exitingNow")
        : action === "background"
          ? tr("sleepTimer.backgroundNow")
          : tr("sleepTimer.pausedNow");
      publishAppToast(msg, "info", "sleep-timer");
    };
    window.addEventListener(SLEEP_TIMER_WARN_EVENT, onWarn);
    window.addEventListener(SLEEP_TIMER_FIRED_EVENT, onFired);
    return () => {
      window.removeEventListener(SLEEP_TIMER_WARN_EVENT, onWarn);
      window.removeEventListener(SLEEP_TIMER_FIRED_EVENT, onFired);
    };
  }, []);

  // Dynamically scale controls, icons, metadata, and header within clean min/max bounds.
  useEffect(() => {
    let rafId = 0;
    const update = () => {
      rafId = 0;
      const next = computeExtUiScale(window.innerWidth, window.innerHeight);
      setUiScale((prev) => (Math.abs(prev - next) >= 0.004 ? next : prev));
      setIsPortraitViewport(window.innerHeight > window.innerWidth);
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
        if (Date.now() >= selfPrefWriteUntilRef.current) {
          swipeEpRef.current = next.swipeEp;
          setSwipeEp(next.swipeEp);
          setPreferHevc(next.preferHevc);
          if (rateRef.current !== next.playbackRate) {
            rateRef.current = next.playbackRate;
            setRate(next.playbackRate);
            videoRef.current?.rate(next.playbackRate);
          }
        }
      } else if (ev.key === STORAGE_KEYS.danmakuConfig && ev.newValue) {
        try {
          const currentRaw = JSON.stringify(getDanmakuConfig());
          if (currentRaw !== ev.newValue) {
            const parsed = JSON.parse(ev.newValue) as Partial<DanmakuConfig>;
            if (parsed && typeof parsed === "object") {
              updateDanmakuConfig(parsed);
            }
          }
        } catch {
          /* ignore malformed cross-window payload */
        }
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const [mouseLeft, setMouseLeft] = useState(false);
  const mouseLeftRef = useRef(false);
  mouseLeftRef.current = mouseLeft;
  const idleSuspended = paused || waiting || !duration || Boolean(err) || controlsLocked || desktopScrubbing || menuOpen || volPopoverOpen || shortcutsOpen || danmakuOpen;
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

  // Keep the floating volume popover open across slight pointer slips and throughout slider dragging.
  useEffect(() => {
    if (controlsLocked || menuOpen) {
      if (volCloseTimerRef.current !== null) {
        window.clearTimeout(volCloseTimerRef.current);
        volCloseTimerRef.current = null;
      }
      volDraggingRef.current = false;
      setVolPopoverOpen(false);
    }
  }, [controlsLocked, menuOpen]);

  useEffect(() => {
    const root = playerRootRef.current;
    if (!root) return undefined;

    const clearCloseTimer = () => {
      if (volCloseTimerRef.current !== null) {
        window.clearTimeout(volCloseTimerRef.current);
        volCloseTimerRef.current = null;
      }
    };

    const scheduleClose = () => {
      clearCloseTimer();
      volCloseTimerRef.current = window.setTimeout(() => {
        volCloseTimerRef.current = null;
        if (!volDraggingRef.current) {
          setVolPopoverOpen(false);
        }
      }, 260);
    };

    const onPointerOver = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      if (target?.closest?.(".player-volume")) {
        clearCloseTimer();
        setVolPopoverOpen(true);
      }
    };

    const onPointerOut = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      if (!target?.closest?.(".player-volume")) return;
      const related = ev.relatedTarget as Element | null;
      if (related?.closest?.(".player-volume")) return;
      if (!volDraggingRef.current) {
        scheduleClose();
      }
    };

    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      if (target?.closest?.(".player-volume-slider")) {
        clearCloseTimer();
        volDraggingRef.current = true;
        setVolPopoverOpen(true);
      } else if (!target?.closest?.(".player-volume")) {
        clearCloseTimer();
        volDraggingRef.current = false;
        setVolPopoverOpen(false);
      }
    };

    const onPointerUp = () => {
      if (!volDraggingRef.current) return;
      volDraggingRef.current = false;
      const hovering = Boolean(root.querySelector(".player-volume:hover"));
      if (!hovering) {
        scheduleClose();
      }
    };

    root.addEventListener("pointerover", onPointerOver);
    root.addEventListener("pointerout", onPointerOut);
    root.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      clearCloseTimer();
      volDraggingRef.current = false;
      root.removeEventListener("pointerover", onPointerOver);
      root.removeEventListener("pointerout", onPointerOut);
      root.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [Boolean(session)]);

  const requestMoreHomeDeckIfNeeded = useCallback((originKind: "home" | "detail", deck: number[], currentId: number) => {
    if (originKind !== "home" || deck.length === 0) return;
    const idx = deck.indexOf(currentId);
    if (idx < 0 || idx < deck.length - 4) return;
    const now = Date.now();
    if (now - lastNeedMoreMsRef.current < 1800) return;
    lastNeedMoreMsRef.current = now;
    void emit("hg:ext-player-need-more", {}).catch(() => {});
  }, []);

  const applyIncomingSession = useCallback((next: ExtPlayerSessionPayload | null) => {
    if (!next) return;
    handbackSentRef.current = false;
    seekedInitialKeyRef.current = "";
    epReqSeqRef.current += 1;
    videoReqSeqRef.current += 1;
    liveTimeRef.current = Math.max(0, next.startTime || 0);
    if (next.playUrl) {
      setBoundedCache(playCacheRef.current, `${next.lineEpoch}:${next.videoId}:${next.ep}`, {
        mainUrl: next.mainUrl || next.playUrl,
        hevcUrl: next.hevcUrl || "",
        qualities: next.qualities || [],
        fallbackUrl: next.playUrl,
      }, MAX_PLAY_CACHE_ENTRIES);
    }
    const nextDeck = Array.isArray(next.feedVideoIds) && next.feedVideoIds.length > 0
      ? next.feedVideoIds.filter((id) => Number.isFinite(id) && id > 0)
      : (next.videoId > 0 ? [next.videoId] : []);
    feedVideoIdsRef.current = nextDeck;
    setFeedVideoIds(nextDeck);
    sessionRef.current = { ...next, feedVideoIds: nextDeck };
    setSession({ ...next, feedVideoIds: nextDeck });
    setActivePlayDanmaku(undefined);
    setPlayingKey("");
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
    const incomingRate = normalizePlaybackRate(next.rate, readPopoutPrefs().playbackRate);
    setRate(incomingRate);
    rateRef.current = incomingRate;
    if (mediaEl) {
      mediaEl.playbackRate = incomingRate;
    }
    swipeEpRef.current = next.swipeEp !== false;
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
    requestMoreHomeDeckIfNeeded(next.originKind, nextDeck, next.videoId);
    wakeFromUserActivity();
    if (next.videoId > 0 && !next.playUrl && next.kind === "video") {
      setWaiting(true);
      if (next.hostHydrating) {
        // Main window already kicked off parallel api.video + api.play during WebView2 boot;
        // only fall back to fetching locally if hydration hasn't landed shortly.
        window.setTimeout(() => {
          const cur = sessionRef.current;
          if (!cur || cur.videoId !== next.videoId || cur.playUrl) return;
          loadVideoByIdRef.current(next.videoId, next.ep || 1, {
            startTime: next.startTime || 0,
            title: next.title,
            feedVideoIds: nextDeck,
            originKind: next.originKind,
            originBucket: next.originBucket,
            reveal: false,
            showToast: false,
          });
        }, 700);
      } else {
        queueMicrotask(() => {
          const cur = sessionRef.current;
          if (!cur || cur.videoId !== next.videoId || cur.playUrl) return;
          loadVideoByIdRef.current(next.videoId, next.ep || 1, {
            startTime: next.startTime || 0,
            title: next.title,
            feedVideoIds: nextDeck,
            originKind: next.originKind,
            originBucket: next.originBucket,
            reveal: false,
            showToast: false,
          });
        });
      }
    }
  }, [clock, requestMoreHomeDeckIfNeeded, wakeFromUserActivity]);

  const loadVideoByIdRef = useRef<
    (videoId: number, requestedEp?: number, opts?: {
      startTime?: number;
      title?: string;
      feedVideoIds?: number[];
      originKind?: "home" | "detail";
      originBucket?: NavBucket;
      reveal?: boolean;
      showToast?: boolean;
      forceFetch?: boolean;
    }) => void
  >(() => {});

  useEffect(() => {
    let alive = true;
    let unlistenSession: UnlistenFn | null = null;
    let unlistenResize: UnlistenFn | null = null;
    let unlistenInteract: UnlistenFn | null = null;
    let unlistenLoadVideo: UnlistenFn | null = null;
    let unlistenHydrated: UnlistenFn | null = null;
    let unlistenDeck: UnlistenFn | null = null;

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

    void listen<LoadVideoEventPayload>("hg:ext-player-load-video", (ev) => {
      const p = ev.payload;
      if (!alive || !p || !p.videoId || p.videoId <= 0) return;
      loadVideoByIdRef.current(p.videoId, p.ep ?? 1, {
        startTime: p.startTime ?? 0,
        title: p.title,
        feedVideoIds: p.feedVideoIds,
        originKind: p.originKind ?? "detail",
        originBucket: p.originBucket,
        reveal: true,
        showToast: true,
      });
      wakeFromUserActivity();
    })
      .then((fn) => {
        if (alive) unlistenLoadVideo = fn;
        else fn();
      })
      .catch(() => {});

    void listen<HydratedMediaPayload>("hg:ext-player-hydrated", (ev) => {
      const p = ev.payload;
      const cur = sessionRef.current;
      if (!alive || !p || !cur || p.videoId !== cur.videoId || p.lineEpoch !== cur.lineEpoch) return;
      if (p.playUrl) {
        const streams: ExtractedStreams = {
          mainUrl: p.mainUrl || p.playUrl,
          hevcUrl: p.hevcUrl || "",
          qualities: Array.isArray(p.qualities) ? p.qualities : [],
          fallbackUrl: p.playUrl,
          danmaku: p.danmaku ?? undefined,
        };
        setBoundedCache(playCacheRef.current, `${cur.lineEpoch}:${p.videoId}:${p.ep}`, streams, MAX_PLAY_CACHE_ENTRIES);
        if (typeof p.liked === "boolean") {
          likedRef.current = p.liked;
          setLiked(p.liked);
        }
        if (typeof p.collected === "boolean") {
          collectedRef.current = p.collected;
          setCollected(p.collected);
        }
        if (typeof p.likeCount === "number") setLikeCount(Math.max(0, p.likeCount));
        if (typeof p.collectCount === "number") setCollectCount(Math.max(0, p.collectCount));
        setActivePlayDanmaku(streams.danmaku);
        setErr("");
        setSession((prev) => {
          if (!prev || prev.videoId !== p.videoId) return prev;
          const updated: ExtPlayerSessionPayload = {
            ...prev,
            hostHydrating: false,
            ep: p.ep || prev.ep,
            title: p.title?.trim() || prev.title,
            windowTitle: p.windowTitle?.trim() || prev.windowTitle,
            author: p.author ?? prev.author,
            desc: p.desc ?? prev.desc,
            score: p.score ?? prev.score,
            coverUrl: p.coverUrl ?? prev.coverUrl,
            episodes: Array.isArray(p.episodes) ? p.episodes : prev.episodes,
            rawPlayUrl: p.rawPlayUrl || p.playUrl!,
            playUrl: p.playUrl!,
            mainUrl: streams.mainUrl,
            hevcUrl: streams.hevcUrl || undefined,
            qualities: streams.qualities.length ? streams.qualities : undefined,
            liked: typeof p.liked === "boolean" ? p.liked : prev.liked,
            collected: typeof p.collected === "boolean" ? p.collected : prev.collected,
            likeCount: typeof p.likeCount === "number" ? Math.max(0, p.likeCount) : prev.likeCount,
            collectCount: typeof p.collectCount === "number" ? Math.max(0, p.collectCount) : prev.collectCount,
          };
          sessionRef.current = updated;
          return updated;
        });
        void emit("hg:ext-player-interact", {
          action: "query",
          kind: "video",
          videoId: p.videoId,
          ep: p.ep || cur.ep,
        }).catch(() => {});
      } else if (p.failedError && !cur.playUrl) {
        loadVideoByIdRef.current(cur.videoId, cur.ep || 1, {
          startTime: cur.startTime || 0,
          title: cur.title,
          feedVideoIds: feedVideoIdsRef.current,
          originKind: cur.originKind,
          originBucket: cur.originBucket,
          reveal: false,
          showToast: false,
        });
      }
    })
      .then((fn) => {
        if (alive) unlistenHydrated = fn;
        else fn();
      })
      .catch(() => {});

    void listen<DeckSyncPayload>("hg:ext-player-deck", (ev) => {
      const p = ev.payload;
      const cur = sessionRef.current;
      if (!alive || !p || !cur || p.originKind !== cur.originKind) return;
      const cleanIds = Array.isArray(p.videoIds)
        ? p.videoIds.filter((id) => Number.isFinite(id) && id > 0)
        : [];
      if (cleanIds.length === 0) return;
      feedVideoIdsRef.current = cleanIds;
      setFeedVideoIds(cleanIds);
    })
      .then((fn) => {
        if (alive) unlistenDeck = fn;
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
      playCacheRef.current.clear();
      detailCacheRef.current.clear();
      sessionRef.current = null;
      setSession(null);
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
      unlistenLoadVideo?.();
      unlistenHydrated?.();
      unlistenDeck?.();
      unlistenStop?.();
    };
  }, [applyIncomingSession, showToast, wakeFromUserActivity]);

  const syncStateToHost = useCallback((
    force: boolean,
    overrides?: Partial<{
      videoId: number;
      ep: number;
      timeSec: number;
      duration: number;
      paused: boolean;
      rate: number;
      muted: boolean;
      volume: number;
      windowTitle: string;
      title: string;
      originKind: "home" | "detail";
      originBucket: NavBucket;
      reveal: boolean;
    }>,
  ) => {
    const s = sessionRef.current;
    if (!s || handbackSentRef.current) return;
    const now = Date.now();
    if (!force && now - lastSyncMsRef.current < 240) return;
    lastSyncMsRef.current = now;
    void invoke("ext_player_sync_state", {
      state: {
        videoId: overrides?.videoId ?? s.videoId,
        ep: overrides?.ep ?? s.ep,
        timeSec: overrides?.timeSec ?? liveTimeRef.current,
        duration: overrides?.duration ?? durationRef.current,
        paused: overrides?.paused ?? pausedRef.current,
        rate: overrides?.rate ?? rateRef.current,
        muted: overrides?.muted ?? mutedRef.current,
        volume: overrides?.volume ?? volumeRef.current,
        windowTitle: overrides?.windowTitle ?? null,
        title: overrides?.title ?? null,
        originKind: overrides?.originKind ?? null,
        originBucket: overrides?.originBucket ?? s.originBucket ?? null,
        reveal: Boolean(overrides?.reveal),
      },
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (err) {
      syncStateToHost(true, { reveal: true });
    }
  }, [err, syncStateToHost]);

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
    selfPrefWriteUntilRef.current = Date.now() + 600;
    setPreferHevc(next);
    void emit("hg:ext-player-pref", { preferHevc: next }).catch(() => {});
  }, []);

  const handleToggleSwipe = useCallback(() => {
    selfPrefWriteUntilRef.current = Date.now() + 600;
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
    detailCacheRef.current.clear();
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
        setBoundedCache(playCacheRef.current, `${nextEpoch}:${s.videoId}:${s.ep}`, streams, MAX_PLAY_CACHE_ENTRIES);
        seekedInitialKeyRef.current = "";
        setActivePlayDanmaku(streams.danmaku);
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

  const streamKey = session
    ? `ext-popout:${session.openSeq ?? 0}:${session.lineEpoch}:${session.videoId}:${session.ep}:${retrySeq}`
    : "ext-popout:none";

  const [videoFit, setVideoFit] = useVideoFit(
    session ? `${session.openSeq ?? 0}:${session.videoId}` : "none",
  );

  const danmaku = useDanmakuSession({
    active: Boolean(session && session.kind === "video"),
    sourceId: session?.sourceId || (session?.sourceRev ? session.sourceRev.split("@")[0] : ""),
    videoId: session?.videoId,
    episodeNum: session?.ep ?? 1,
    episodes: session?.episodes ?? [],
    videoTitle: session?.title ?? "",
    playKey: streamKey,
    playingKey,
    paused,
    hasNativeCap: Boolean(session?.canDanmaku),
    playDanmaku: activePlayDanmaku,
  });

  // Pre-fetch next episode (or next drama when on last episode / swipeEp off) for instant wheel switching.
  const prefetchNextMedia = useCallback(() => {
    const s = sessionRef.current;
    if (!s || s.kind !== "video") return;
    if (s.episodes.length > 1) {
      const curIdx = s.episodes.findIndex((e) => e.ep_num === s.ep);
      const nextItem = curIdx >= 0 ? s.episodes[curIdx + 1] : undefined;
      if (nextItem) {
        const cacheKey = `${s.lineEpoch}:${s.videoId}:${nextItem.ep_num}`;
        if (!playCacheRef.current.has(cacheKey)) {
          void api.play(s.videoId, nextItem.ep_num, false)
            .then((info) => {
              const streams = extractStreamsFromPlayInfo(info);
              if (streams.fallbackUrl) {
                setBoundedCache(playCacheRef.current, cacheKey, streams, MAX_PLAY_CACHE_ENTRIES);
              }
            })
            .catch(() => {});
        }
      }
    }
    const deck = feedVideoIdsRef.current;
    if (deck.length > 1) {
      const feedIdx = deck.indexOf(s.videoId);
      const nextVid = feedIdx >= 0 ? deck[feedIdx + 1] : undefined;
      if (nextVid && nextVid > 0) {
        const dKey = `${s.lineEpoch}:${nextVid}`;
        const existingDetail = detailCacheRef.current.get(dKey);
        const prefetchPlay = (d: Detail) => {
          const firstEp = Array.isArray(d.episodes) && d.episodes.length > 0 ? d.episodes[0].ep_num : 1;
          const pKey = `${s.lineEpoch}:${nextVid}:${firstEp}`;
          if (playCacheRef.current.has(pKey)) return;
          void api.play(nextVid, firstEp, false)
            .then((info) => {
              const streams = extractStreamsFromPlayInfo(info);
              if (streams.fallbackUrl) {
                setBoundedCache(playCacheRef.current, pKey, streams, MAX_PLAY_CACHE_ENTRIES);
              }
            })
            .catch(() => {});
        };
        if (existingDetail) {
          prefetchPlay(existingDetail);
        } else {
          void api.video(nextVid)
            .then((d) => {
              setBoundedCache(detailCacheRef.current, dKey, d, MAX_DETAIL_CACHE_ENTRIES);
              prefetchPlay(d);
            })
            .catch(() => {});
        }
      }
    }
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

  /** Optimistic, cancellable drama switcher used by wheel, arrows, next button, and main-window click redirect. */
  const loadVideoById = useCallback((
    videoId: number,
    requestedEp = 1,
    opts?: {
      startTime?: number;
      title?: string;
      feedVideoIds?: number[];
      originKind?: "home" | "detail";
      originBucket?: NavBucket;
      reveal?: boolean;
      showToast?: boolean;
      forceFetch?: boolean;
    },
  ) => {
    const s = sessionRef.current;
    if (!s || videoId <= 0) return;

    reportHistoryToHost(liveTimeRef.current, durationRef.current, s.ep);
    const reqSeq = ++videoReqSeqRef.current;
    epReqSeqRef.current += 1;

    const nextOriginKind = opts?.originKind ?? s.originKind;
    const nextOriginBucket = opts?.originBucket ?? s.originBucket;
    const nextDeck = opts?.feedVideoIds && opts.feedVideoIds.length > 0
      ? opts.feedVideoIds.filter((id) => Number.isFinite(id) && id > 0)
      : (feedVideoIdsRef.current.includes(videoId) ? feedVideoIdsRef.current : [videoId]);
    feedVideoIdsRef.current = nextDeck;
    setFeedVideoIds(nextDeck);

    const startSec = Math.max(0, opts?.startTime ?? 0);
    const detailKey = `${s.lineEpoch}:${videoId}`;
    const cachedDetail = opts?.forceFetch ? undefined : detailCacheRef.current.get(detailKey);
    const cachedEpisodes = cachedDetail && Array.isArray(cachedDetail.episodes) ? cachedDetail.episodes : [];
    const resolvedEp = cachedEpisodes.length > 0
      ? (cachedEpisodes.some((e) => e.ep_num === requestedEp) ? requestedEp : cachedEpisodes[0].ep_num)
      : Math.max(1, requestedEp || 1);
    const playKey = `${s.lineEpoch}:${videoId}:${resolvedEp}`;
    const cachedStreams = opts?.forceFetch ? undefined : playCacheRef.current.get(playKey);

    const immediateTitle = cachedDetail?.title?.trim() || opts?.title?.trim() || "";
    const immediateWinTitle = formatExtWindowTitle(immediateTitle || String(videoId), resolvedEp, cachedEpisodes.length);

    seekedInitialKeyRef.current = "";
    liveTimeRef.current = startSec;
    durationRef.current = 0;
    clock.publish(startSec);
    setDuration(0);
    setErr("");
    setPaused(false);
    pausedRef.current = false;
    setWaiting(!cachedStreams);
    setSelectedQualityId(null);
    setLikePending(false);
    setCollectPending(false);

    const nextLiked = Boolean(cachedDetail?.interaction?.liked);
    const nextCollected = Boolean(cachedDetail?.interaction?.collected);
    likedRef.current = nextLiked;
    setLiked(nextLiked);
    collectedRef.current = nextCollected;
    setCollected(nextCollected);
    setLikeCount(Math.max(0, Number(cachedDetail?.counts?.like) || 0));
    setCollectCount(Math.max(0, Number(cachedDetail?.counts?.collect) || 0));

    const immediateSession: ExtPlayerSessionPayload = {
      ...s,
      videoId,
      kind: "video",
      title: immediateTitle || s.title,
      author: cachedDetail?.author?.name,
      desc: cachedDetail?.description,
      score: cachedDetail?.score,
      coverUrl: cachedDetail?.cover,
      ep: resolvedEp,
      episodes: cachedEpisodes,
      ...(cachedStreams ? {
        rawPlayUrl: cachedStreams.fallbackUrl,
        playUrl: cachedStreams.fallbackUrl,
        mainUrl: cachedStreams.mainUrl,
        hevcUrl: cachedStreams.hevcUrl || undefined,
        qualities: cachedStreams.qualities.length ? cachedStreams.qualities : undefined,
      } : {
        rawPlayUrl: "",
        playUrl: "",
        mainUrl: "",
        hevcUrl: undefined,
        qualities: undefined,
      }),
      selectedQualityId: null,
      liked: nextLiked,
      collected: nextCollected,
      likeCount: Math.max(0, Number(cachedDetail?.counts?.like) || 0),
      collectCount: Math.max(0, Number(cachedDetail?.counts?.collect) || 0),
      startTime: startSec,
      paused: false,
      duration: 0,
      originKind: nextOriginKind,
      originBucket: nextOriginBucket,
      feedVideoIds: nextDeck,
      windowTitle: immediateWinTitle,
    };
    sessionRef.current = immediateSession;
    setSession(immediateSession);
    setActivePlayDanmaku(cachedStreams?.danmaku);
    setPlayingKey("");

    syncStateToHost(true, {
      videoId,
      ep: resolvedEp,
      timeSec: startSec,
      duration: 0,
      paused: false,
      title: immediateTitle || undefined,
      originKind: nextOriginKind,
      originBucket: nextOriginBucket,
      windowTitle: immediateWinTitle,
      reveal: opts?.reveal,
    });
    void emit("hg:ext-player-video-changed", {
      videoId,
      ep: resolvedEp,
      title: immediateTitle || undefined,
      originKind: nextOriginKind,
      originBucket: nextOriginBucket,
      feedVideoIds: nextDeck,
    }).catch(() => {});
    requestMoreHomeDeckIfNeeded(nextOriginKind, nextDeck, videoId);

    const finalizeWithDetailAndStreams = (detail: Detail | undefined, targetEp: number, streams: ExtractedStreams) => {
      if (videoReqSeqRef.current !== reqSeq) return;
      const finalEpisodes = detail && Array.isArray(detail.episodes) ? detail.episodes : [];
      const finalTitle = detail?.title?.trim() || opts?.title?.trim() || String(videoId);
      const finalWinTitle = formatExtWindowTitle(finalTitle, targetEp, finalEpisodes.length);
      const finalLiked = Boolean(detail?.interaction?.liked);
      const finalCollected = Boolean(detail?.interaction?.collected);
      const finalLikeCount = Math.max(0, Number(detail?.counts?.like) || 0);
      const finalCollectCount = Math.max(0, Number(detail?.counts?.collect) || 0);

      likedRef.current = finalLiked;
      setLiked(finalLiked);
      collectedRef.current = finalCollected;
      setCollected(finalCollected);
      setLikeCount(finalLikeCount);
      setCollectCount(finalCollectCount);
      setActivePlayDanmaku(streams.danmaku);

      setSession((prev) => {
        if (!prev || prev.videoId !== videoId) return prev;
        const updated: ExtPlayerSessionPayload = {
          ...prev,
          title: finalTitle,
          author: detail?.author?.name,
          desc: detail?.description,
          score: detail?.score,
          coverUrl: detail?.cover,
          ep: targetEp,
          episodes: finalEpisodes,
          rawPlayUrl: streams.fallbackUrl,
          playUrl: streams.fallbackUrl,
          mainUrl: streams.mainUrl,
          hevcUrl: streams.hevcUrl || undefined,
          qualities: streams.qualities.length ? streams.qualities : undefined,
          liked: finalLiked,
          collected: finalCollected,
          likeCount: finalLikeCount,
          collectCount: finalCollectCount,
          windowTitle: finalWinTitle,
        };
        sessionRef.current = updated;
        return updated;
      });
      syncStateToHost(true, {
        videoId,
        ep: targetEp,
        timeSec: startSec,
        duration: 0,
        paused: false,
        title: finalTitle,
        originKind: nextOriginKind,
        originBucket: nextOriginBucket,
        windowTitle: finalWinTitle,
      });
      void emit("hg:ext-player-video-changed", {
        videoId,
        ep: targetEp,
        title: finalTitle,
        originKind: nextOriginKind,
        originBucket: nextOriginBucket,
        feedVideoIds: nextDeck,
      }).catch(() => {});
      void emit("hg:ext-player-interact", {
        action: "query",
        kind: "video",
        videoId,
        ep: targetEp,
      }).catch(() => {});
      if (opts?.showToast !== false && finalTitle) {
        showToast(finalTitle);
      }
    };

    if (cachedDetail && cachedStreams) {
      void emit("hg:ext-player-interact", {
        action: "query",
        kind: "video",
        videoId,
        ep: resolvedEp,
      }).catch(() => {});
      if (opts?.showToast !== false && immediateTitle) {
        showToast(immediateTitle);
      }
      return;
    }

    void (async () => {
      const initialTargetEp = Math.max(1, requestedEp || 1);
      const initialPlayKey = `${s.lineEpoch}:${videoId}:${initialTargetEp}`;
      const cachedInitialStreams = opts?.forceFetch ? undefined : playCacheRef.current.get(initialPlayKey);

      // Run api.video and api.play IN PARALLEL so switching videos saves a full network round-trip.
      const detailPromise = cachedDetail
        ? Promise.resolve(cachedDetail)
        : api.video(videoId);
      const playPromise = cachedInitialStreams
        ? Promise.resolve(null as PlayInfo | null)
        : api.play(videoId, initialTargetEp, true).catch((err) => ({ __playErr: err }));

      const [detailSettled, playSettled] = await Promise.allSettled([detailPromise, playPromise]);
      if (videoReqSeqRef.current !== reqSeq) return;

      let detail: Detail | undefined = cachedDetail;
      if (detailSettled.status === "fulfilled" && detailSettled.value) {
        detail = detailSettled.value;
        if (!cachedDetail) {
          setBoundedCache(detailCacheRef.current, detailKey, detail, MAX_DETAIL_CACHE_ENTRIES);
        }
      } else if (!cachedDetail) {
        throw detailSettled.status === "rejected"
          ? detailSettled.reason
          : new Error(tr("feed.videoTemporarilyUnavailable"));
      }

      const eps = Array.isArray(detail?.episodes) ? detail.episodes : [];
      const targetEp = eps.length > 0
        ? (eps.some((e) => e.ep_num === initialTargetEp) ? initialTargetEp : eps[0].ep_num)
        : initialTargetEp;
      const targetPlayKey = `${s.lineEpoch}:${videoId}:${targetEp}`;
      let streams: ExtractedStreams | undefined = opts?.forceFetch ? undefined : playCacheRef.current.get(targetPlayKey);

      if (!streams && targetEp === initialTargetEp && playSettled.status === "fulfilled" && playSettled.value) {
        const val = playSettled.value as PlayInfo | { __playErr: unknown };
        if (!("__playErr" in val)) {
          const extracted = extractStreamsFromPlayInfo(val);
          if (extracted.fallbackUrl) {
            streams = extracted;
            setBoundedCache(playCacheRef.current, targetPlayKey, extracted, MAX_PLAY_CACHE_ENTRIES);
          }
        }
      }

      if (!streams) {
        try {
          const info = await api.play(videoId, targetEp, true);
          if (videoReqSeqRef.current !== reqSeq) return;
          const extracted = extractStreamsFromPlayInfo(info);
          if (extracted.fallbackUrl) {
            streams = extracted;
            setBoundedCache(playCacheRef.current, targetPlayKey, extracted, MAX_PLAY_CACHE_ENTRIES);
          }
        } catch (playErr) {
          if (videoReqSeqRef.current !== reqSeq) return;
          const directMain = typeof detail?.video_url === "string" ? detail.video_url.trim() : "";
          const directHevc = typeof detail?.video_url_hevc === "string" ? detail.video_url_hevc.trim() : "";
          if (directMain || directHevc) {
            streams = {
              mainUrl: directMain || directHevc,
              hevcUrl: directHevc,
              qualities: [],
              fallbackUrl: directMain || directHevc,
            };
          } else {
            throw playErr;
          }
        }
      }
      if (!streams && detail && (detail.video_url || detail.video_url_hevc)) {
        const directMain = (detail.video_url || "").trim();
        const directHevc = (detail.video_url_hevc || "").trim();
        if (directMain || directHevc) {
          streams = {
            mainUrl: directMain || directHevc,
            hevcUrl: directHevc,
            qualities: [],
            fallbackUrl: directMain || directHevc,
          };
        }
      }
      if (videoReqSeqRef.current !== reqSeq) return;
      if (streams?.fallbackUrl) {
        finalizeWithDetailAndStreams(detail, targetEp, streams);
      } else {
        setWaiting(false);
        setErr(tr("feed.videoTemporarilyUnavailable"));
      }
    })().catch((error) => {
      if (videoReqSeqRef.current !== reqSeq) return;
      setWaiting(false);
      setErr(error instanceof Error ? error.message : tr("feed.videoTemporarilyUnavailable"));
    });
  }, [clock, reportHistoryToHost, requestMoreHomeDeckIfNeeded, showToast, syncStateToHost]);

  loadVideoByIdRef.current = loadVideoById;

  const switchVideo = useCallback((delta: -1 | 1) => {
    const s = sessionRef.current;
    if (!s) return;
    const deck = feedVideoIdsRef.current;
    const curIdx = deck.indexOf(s.videoId);
    const targetId = curIdx >= 0 ? deck[curIdx + delta] : undefined;
    if (!targetId) {
      if (delta > 0 && s.originKind === "home") {
        const now = Date.now();
        if (now - lastNeedMoreMsRef.current > 1500) {
          lastNeedMoreMsRef.current = now;
          void emit("hg:ext-player-need-more", {}).catch(() => {});
        }
      }
      showToast(delta < 0 ? tr("feed.atTheStart") : tr("feed.atTheEnd"));
      return;
    }
    loadVideoById(targetId, 1, {
      startTime: 0,
      originKind: s.originKind,
      feedVideoIds: deck,
      showToast: true,
    });
  }, [loadVideoById, showToast]);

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
    setActivePlayDanmaku(cached?.danmaku);
    setPlayingKey("");

    syncStateToHost(true, {
      ep: nextEp,
      timeSec: 0,
      duration: 0,
      paused: false,
      windowTitle: nextTitle,
    });
    void emit("hg:ext-player-video-changed", {
      videoId: s.videoId,
      ep: nextEp,
      title: s.title,
      originKind: s.originKind,
      feedVideoIds: feedVideoIdsRef.current,
    }).catch(() => {});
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
          setBoundedCache(playCacheRef.current, cacheKey, streams, MAX_PLAY_CACHE_ENTRIES);
          setActivePlayDanmaku(streams.danmaku);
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

  /** Unified desktop step matching upstream useFeedViewport.ts (resolveDesktopStep). */
  const stepDirection = useCallback((delta: -1 | 1) => {
    const s = sessionRef.current;
    if (!s) return;
    const episodeMode = swipeEpRef.current || (fullscreenRef.current && s.episodes.length > 1);
    if (episodeMode && s.episodes.length > 1) {
      const epIdx = s.episodes.findIndex((e) => e.ep_num === s.ep);
      if (epIdx >= 0 && s.episodes[epIdx + delta]) {
        switchEpisode(delta);
        return;
      }
      if (!fullscreenRef.current && feedVideoIdsRef.current.length > 1) {
        const feedIdx = feedVideoIdsRef.current.indexOf(s.videoId);
        if (feedIdx >= 0 && feedVideoIdsRef.current[feedIdx + delta] !== undefined) {
          switchVideo(delta);
          return;
        }
      }
      showToast(delta < 0 ? tr("feed.alreadyAtTheFirstEpisode") : tr("feed.alreadyAtTheLastEpisode"));
      return;
    }
    if (feedVideoIdsRef.current.length > 1) {
      switchVideo(delta);
      return;
    }
    if (s.episodes.length > 1) {
      switchEpisode(delta);
    }
  }, [showToast, switchEpisode, switchVideo]);

  const stepDirectionRef = useRef(stepDirection);
  stepDirectionRef.current = stepDirection;

  const hasSession = Boolean(session);

  // Native { passive: false } wheel switcher matching upstream useFeedViewport.ts:
  // swipeEp ON switches episodes (crossing into prev/next drama at boundary outside fullscreen);
  // swipeEp OFF switches dramas directly; never hijacks volume.
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el || !hasSession) return undefined;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      if (controlsLockedRef.current || menuOpenRef.current || shortcutsOpenRef.current || danmakuOpenRef.current) return;
      const cur = sessionRef.current;
      if (!cur) return;
      const canWheelEp = (swipeEpRef.current || fullscreenRef.current) && cur.episodes.length > 1;
      const canWheelVideo = feedVideoIdsRef.current.length > 1;
      if (!canWheelEp && !canWheelVideo) return;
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
      stepDirectionRef.current(dir);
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
    showToast(next ? tr("feed.addedToLikes") : tr("feed.removedFromLikes"), next ? "heart" : "info");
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
    showToast(next ? tr("feed.savedToFavorites") : tr("common.removedFromFavorites"), next ? "star" : "info");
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
    // Silence, pause, and immediately unmount media tree before handback so zero double audio or lingering buffers occur.
    if (mediaEl) mediaEl.muted = true;
    videoRef.current?.pause("ext_handback");
    playCacheRef.current.clear();
    detailCacheRef.current.clear();
    sessionRef.current = null;
    setSession(null);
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
        title: s.title,
        originKind: s.originKind,
        originBucket: s.originBucket,
        reveal: false,
      },
    }).catch(() => {
      handbackSentRef.current = false;
    });
  }, []);

  const handleCloseWindow = useCallback(async () => {
    if (handbackSentRef.current) return;
    handbackSentRef.current = true;
    const s = sessionRef.current;
    const mediaEl = videoRef.current?.el();
    if (mediaEl) mediaEl.muted = true;
    videoRef.current?.pause("ext_close");
    if (s) {
      const elTime = mediaEl?.currentTime;
      const curTime = elTime !== undefined && Number.isFinite(elTime) && elTime >= 0
        ? elTime
        : liveTimeRef.current;
      playCacheRef.current.clear();
      detailCacheRef.current.clear();
      sessionRef.current = null;
      setSession(null);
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
          title: s.title,
          originKind: s.originKind,
          originBucket: s.originBucket,
          reveal: false,
        },
      }).catch(() => {});
    }
    await invoke("ext_player_close", { handback: false }).catch(async () => {
      await getCurrentWindow().close().catch(() => {});
    });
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
    const ok = await copyVideoUrl(effectivePlayUrl || s.rawPlayUrl, s.playUrl);
    if (ok) {
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1600);
    }
  }, [effectivePlayUrl]);

  const handleOpenDownload = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    const qualityInfo = buildDownloadQualityOptions({
      qualityPlan: quality.plan,
      qualities: s.qualities,
      mainUrl: s.mainUrl || s.playUrl,
      hevcUrl: s.hevcUrl,
    });
    void invoke("ext_player_open_download", {
      payload: {
        videoId: s.videoId,
        title: s.title,
        currentEp: s.ep,
        currentStreamUrl: effectivePlayUrl || s.rawPlayUrl || s.playUrl,
        episodes: s.episodes,
        preferHevc,
        preferQuality: quality.plan.active?.label ?? s.qualityLabel,
        qualities: qualityInfo.options,
        selectedQualityValue: qualityInfo.activeValue,
      },
    }).catch(() => {});
  }, [effectivePlayUrl, preferHevc, quality.plan]);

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
    const normalized = normalizePlaybackRate(next, rateRef.current);
    selfPrefWriteUntilRef.current = Date.now() + 800;
    rateRef.current = normalized;
    setRate(normalized);
    videoRef.current?.rate(normalized);
    syncStateToHost(true, { rate: normalized });
    void emit("hg:ext-player-pref", { playbackRate: normalized }).catch(() => {});
    if (notify) {
      showToast(normalized === 1 ? tr("player.normal") : `${normalized}x`);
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
      if (danmakuOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          setDanmakuOpen(false);
        }
        return;
      }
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
        } else {
          stepDirectionRef.current(-1);
        }
        wakeFromUserActivity();
      } else if (key === "ArrowDown") {
        e.preventDefault();
        if (e.shiftKey) {
          changeVolume(volumeRef.current - VOLUME_KEY_STEP, true);
        } else {
          stepDirectionRef.current(1);
        }
        wakeFromUserActivity();
      } else if (key === "m" || key === "M") {
        e.preventDefault();
        toggleMute();
        wakeFromUserActivity();
      } else if (key === "f" || key === "F") {
        e.preventDefault();
        void handleToggleFullscreen();
      } else if ((key === "p" || key === "P") && !e.shiftKey && !e.repeat) {
        e.preventDefault();
        handleHandback();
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
    changeRate, changeVolume, controlsLocked, danmakuOpen, fullscreen, handleFav, handleHandback,
    handleLike, handleReplay, handleSeek, handleToggleFullscreen, handleTogglePin, menuOpen,
    shortcutsOpen, showToast, toggleMute, wakeFromUserActivity,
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
  const currentEpisode = epIdx >= 0 ? session.episodes[epIdx] : undefined;
  const playbackTitle = (session.episodes.length > 1 ? episodeDisplayTitle(currentEpisode) : undefined) || session.title;
  const feedIdx = feedVideoIds.indexOf(session.videoId);
  const canPrevEp = session.episodes.length > 1 && epIdx > 0;
  const canNextEp = session.episodes.length > 1 && epIdx >= 0 && epIdx < session.episodes.length - 1;
  const canPrevVideo = feedVideoIds.length > 1 && feedIdx > 0;
  const canNextVideo = feedVideoIds.length > 1 && feedIdx >= 0 && feedIdx < feedVideoIds.length - 1;
  const episodeStepMode = (swipeEp || fullscreen) && session.episodes.length > 1;
  const canStepPrev = episodeStepMode
    ? canPrevEp || (!fullscreen && canPrevVideo)
    : feedVideoIds.length > 1
      ? canPrevVideo
      : canPrevEp;
  const canStepNext = episodeStepMode
    ? canNextEp || (!fullscreen && canNextVideo)
    : feedVideoIds.length > 1
      ? canNextVideo
      : canNextEp;
  const showBrowseInline = session.episodes.length > 1 || feedVideoIds.length > 1;
  const browseCounterText = episodeStepMode && epIdx >= 0
    ? `${String(epIdx + 1).padStart(2, "0")} / ${String(session.episodes.length).padStart(2, "0")}`
    : feedVideoIds.length > 1 && feedIdx >= 0
      ? `${String(feedIdx + 1).padStart(2, "0")} / ${String(feedVideoIds.length).padStart(2, "0")}`
      : session.episodes.length > 1 && epIdx >= 0
        ? `${String(epIdx + 1).padStart(2, "0")} / ${String(session.episodes.length).padStart(2, "0")}`
        : "";
  const bottomNextIsEp = episodeStepMode
    ? canNextEp || (!canNextVideo && session.episodes.length > 1)
    : !canNextVideo && canNextEp;
  const bottomNextTitle = bottomNextIsEp ? tr("feed.nextEp") : tr("feed.nextVideo");
  const bottomNextHandler = showBrowseInline
    ? () => {
        if (episodeStepMode) {
          stepDirection(1);
        } else if (canNextVideo) {
          switchVideo(1);
        } else if (canNextEp) {
          switchEpisode(1);
        } else if (feedVideoIds.length > 1) {
          switchVideo(1);
        }
      }
    : undefined;
  const bottomNextDisabled = episodeStepMode
    ? !canStepNext
    : !canNextVideo && !canNextEp;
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
      data-ext-vol-open={volPopoverOpen ? "true" : undefined}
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
        if (!pausedRef.current && !desktopScrubbing && !menuOpen && !volPopoverOpen && !shortcutsOpen && !danmakuOpen && !controlsLocked && !waiting && !err) {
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
          {nativeProbed && (
          <VideoSurface
            ref={videoRef}
            src={effectivePlayUrl}
            preferDirect={Boolean(session.preferDirect)}
            preferFlv={Boolean(session.preferFlv)}
            poster={session.coverUrl}
            autoPlay={!session.paused}
            active
            reportPortraitDock={false}
            ambientGlow={prefs.ambientGlow}
            balanceVolume={prefs.balanceVolume}
            hlsLevel={quality.plan.hlsLevel}
            onHlsLevelsChange={quality.setHlsLevels}
            pictureEnhancement={pictureEnhancement}
            danmaku={danmaku.canvasProps}
            muted={muted}
            volume={volume}
            rate={rate}
            fit={videoFit}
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
            onSize={(w, h, mKey) => {
              if (mKey && mKey !== streamKey) return false;
              if (w > 0 && h > 0) {
                lastResizedKeyRef.current = `${streamKey}:${w}x${h}`;
                void invoke("ext_player_resize_for_video", { width: w, height: h }).catch(() => {});
              }
            }}
            onPlay={() => {
              pausedRef.current = false;
              setPaused(false);
              setPlayingKey(streamKey);
              syncStateToHost(true, { paused: false });
            }}
            onPlaying={() => {
              pausedRef.current = false;
              setPaused(false);
              setPlayingKey(streamKey);
              setWaiting(false);
              setErr("");
              const mediaEl = videoRef.current?.el();
              if (mediaEl && mediaEl.videoWidth > 0 && mediaEl.videoHeight > 0) {
                const sig = `${streamKey}:${mediaEl.videoWidth}x${mediaEl.videoHeight}`;
                if (lastResizedKeyRef.current !== sig) {
                  lastResizedKeyRef.current = sig;
                  void invoke("ext_player_resize_for_video", {
                    width: mediaEl.videoWidth,
                    height: mediaEl.videoHeight,
                  }).catch(() => {});
                }
              } else {
                syncStateToHost(true, { paused: false, reveal: true });
              }
              syncStateToHost(true, { paused: false });
              prefetchNextMedia();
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
              syncStateToHost(true, { reveal: true });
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
              if (consumeSleepTimerEpisodeEnd()) return;
              if (canNextEp) switchEpisode(1);
              else if (canNextVideo) switchVideo(1);
            }}
          />
          )}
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
          <span data-tauri-drag-region>{playbackTitle}</span>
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
              {pinned ? <IPinF size={16} /> : <IPin size={16} strokeWidth={1.7} />}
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

        {/* 右侧操作栏：完整复用原版 .desktop-social（切集/切剧箭头、复制地址、下载、点赞、收藏） */}
        <div className="absolute z-20 flex flex-col items-center desktop-social">
          {showBrowseInline && (
            <div className="desktop-browse-inline">
              <Button
                onClick={() => stepDirection(-1)}
                disabled={!canStepPrev}
                aria-label={tr("feed.previous")}
                data-tooltip={tr("feed.previous2")}
              >
                <IChevronUp size={19} strokeWidth={1.8} />
              </Button>
              <Button
                onClick={() => stepDirection(1)}
                disabled={!canStepNext}
                aria-label={tr("feed.next")}
                data-tooltip={tr("feed.next2")}
              >
                <IChevronDown size={19} strokeWidth={1.8} />
              </Button>
              {browseCounterText && <small>{browseCounterText}</small>}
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
          <p className="mt-1 text-[14px] leading-snug hg-ink-2 hg-ov-shadow clamp-2">{playbackTitle}</p>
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
                  if (!effectivePlayUrl && session.videoId > 0) {
                    loadVideoById(session.videoId, session.ep, {
                      originKind: session.originKind,
                      feedVideoIds: feedVideoIdsRef.current,
                      showToast: false,
                      forceFetch: true,
                    });
                  } else {
                    setRetrySeq((n) => n + 1);
                  }
                }}
              >
                {tr("common.retry")}
              </Button>
            </div>
          </div>
        )}

        {/* 直接复用原版桌面控制条 PlayerControls（单行不换行，完整支持弹幕、滚轮切集/切剧、画质、线路、倍速、音量、锁屏、快捷键、视频信息、小窗归还、全屏） */}
        <PlayerControls
          videoFit={videoFit}
          onVideoFit={setVideoFit}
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
          nextDisabled={bottomNextDisabled}
          nextTitle={bottomNextTitle}
          swipeEp={swipeEp}
          keepSwipeOutsideMore={isPortraitViewport}
          moveDanmakuToMore={isPortraitViewport}
          preferHevc={preferHevc}
          danmakuOn={danmaku.enabled}
          onOpenDanmaku={session.kind === "video" ? () => setDanmakuOpen(true) : undefined}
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
          onNext={bottomNextHandler}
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
              aria-keyshortcuts="P"
              data-tooltip={`${tr("ext.miniRestore")} P`}
              onClick={handleHandback}
            >
              <IMiniPlayer size={18} />
            </Button>
          )}
        />
      </div>

      {danmakuOpen && session.kind === "video" && (
        <Suspense fallback={null}>
          <DanmakuQuickPanel
            open={danmakuOpen}
            onClose={() => setDanmakuOpen(false)}
            controller={danmaku}
            useSideDrawer={false}
          />
        </Suspense>
      )}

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

      <ToastHost bottomOffset={96} />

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
