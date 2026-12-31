import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { isMobile } from "../shared/api/api";
import type { Episode, Post } from "../shared/api/types";
import { tr } from "../shared/i18n";
import {
  ACTION_TOAST_SLOT, useAccount, useNavigation, usePlaybackAudio, useSourceState, useToast, type Toast,
} from "../shared/model/store";
import { exitDesktopMiniPip, isDesktopMiniPipActive } from "../shared/model/desktopMiniPip";
import { exitPortraitDock, getPortraitDockSnapshot } from "../shared/model/portraitDock";
import { Button } from "../shared/ui/ios/controls";
import { Toggle } from "../shared/ui/ui";
import { ICheck, IInfo, ILink } from "../shared/ui/icons";
import type { PlaybackClock, VideoHandle } from "../features/playback";
import type { ResolvedQualityOption, ResolvedQualityPlan } from "../features/playback/qualityPolicy";
import {
  buildDownloadQualityOptions, openDownloadPicker, openDownloadQueue, useActiveDownloadCount, useDownloadModalState,
} from "./downloadStore";
import { IDownload, IForward5, IMiniPlayer, IRewind5, ISourceHub } from "./icons";
import {
  clearPendingHomeRestore, closeMiniPlayerAsync, consumePoppedOriginPage, getHomeFeedDeck, getMiniSession,
  peekPendingHomeRestore, registerLiveFeed, setDefaultStandalonePlayer, startMiniFromLive, unregisterLiveFeed,
  useDefaultStandalonePlayer, useLivePlayback, useMiniSession, usePendingRestoreSeq, type ExtPlayerLiveState,
} from "./miniPlayerStore";
import {
  matchHubItemsWithInstalled, openSourceHub, useSourceHubState,
} from "./sourceHubStore";
import { toggleVideoInfoVisible, useVideoInfoVisible } from "./videoInfoStore";
import { copyVideoUrl, resolveCopyableVideoUrl } from "./videoUrl";
import "./desktopExt.css";

const SEEK_BUTTON_STEP_SECS = 5;

export function DesktopSeekStepButtons({
  clock,
  duration,
  disabled = false,
  onSeek,
  onNotify,
}: {
  clock: PlaybackClock;
  duration: number;
  disabled?: boolean;
  onSeek: (targetSec: number, source?: string) => void;
  onNotify?: (msg: string) => void;
}) {
  const stepBy = (delta: number) => {
    const cur = clock.getSnapshot();
    const current = Number.isFinite(cur) && cur >= 0 ? cur : 0;
    const max = Number.isFinite(duration) && duration > 0
      ? Math.max(0, duration - 0.15)
      : Number.POSITIVE_INFINITY;
    const next = Math.max(0, Math.min(max, current + delta));
    onSeek(next, delta < 0 ? "ext_rewind_btn" : "ext_forward_btn");
    onNotify?.(delta < 0 ? tr("feed.rewindS", Math.abs(delta)) : tr("feed.forwardS", delta));
  };

  const rewindLabel = tr("feed.rewindS", SEEK_BUTTON_STEP_SECS);
  const forwardLabel = tr("feed.forwardS", SEEK_BUTTON_STEP_SECS);

  return (
    <>
      <Button
        className="player-control ext-seek-btn"
        disabled={disabled}
        aria-label={rewindLabel}
        data-tooltip={rewindLabel}
        onClick={() => stepBy(-SEEK_BUTTON_STEP_SECS)}
      >
        <IRewind5 size={19} strokeWidth={1.7} />
      </Button>
      <Button
        className="player-control ext-seek-btn"
        disabled={disabled}
        aria-label={forwardLabel}
        data-tooltip={forwardLabel}
        onClick={() => stepBy(SEEK_BUTTON_STEP_SECS)}
      >
        <IForward5 size={19} strokeWidth={1.7} />
      </Button>
    </>
  );
}

export function DesktopInlineSeekButtons({
  clock,
  duration,
  onSeek,
}: {
  clock: PlaybackClock;
  duration: number;
  onSeek: (targetSec: number) => void;
}) {
  if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return null;

  const stepBy = (delta: number) => {
    const cur = clock.getSnapshot();
    const current = Number.isFinite(cur) && cur >= 0 ? cur : 0;
    const max = Number.isFinite(duration) && duration > 0
      ? Math.max(0, duration - 0.15)
      : Number.POSITIVE_INFINITY;
    onSeek(Math.max(0, Math.min(max, current + delta)));
  };

  const rewindLabel = tr("feed.rewindS", SEEK_BUTTON_STEP_SECS);
  const forwardLabel = tr("feed.forwardS", SEEK_BUTTON_STEP_SECS);

  return (
    <>
      <Button
        onClick={() => stepBy(-SEEK_BUTTON_STEP_SECS)}
        aria-label={rewindLabel}
        title={rewindLabel}
        className="pressable"
      >
        <IRewind5 size={16} strokeWidth={1.8} />
      </Button>
      <Button
        onClick={() => stepBy(SEEK_BUTTON_STEP_SECS)}
        aria-label={forwardLabel}
        title={forwardLabel}
        className="pressable"
      >
        <IForward5 size={16} strokeWidth={1.8} />
      </Button>
    </>
  );
}

export function DesktopSocialExtButtons({ hasVideo = true }: { hasVideo?: boolean }) {
  const live = useLivePlayback();
  const toast = useToast();
  const [copiedUrl, setCopiedUrl] = useState(false);

  if (isMobile || import.meta.env.VITE_APP_EDITION === "tv" || !hasVideo) return null;

  return (
    <>
      <Button
        type="button"
        className={`flex flex-col items-center justify-center pressable ext-social-btn ${copiedUrl ? "is-copied" : ""}`}
        aria-label={tr("ext.copyVideoUrl")}
        data-tooltip={copiedUrl ? tr("ext.videoUrlCopied") : tr("ext.copyVideoUrl")}
        onClick={() => {
          void copyVideoUrl(live?.rawPlayUrl, live?.playUrl).then((ok) => {
            if (ok) {
              setCopiedUrl(true);
              window.setTimeout(() => setCopiedUrl(false), 1600);
            }
          });
        }}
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
        onClick={() => {
          if (!live || live.videoId <= 0) {
            toast(tr("ext.videoUrlUnavailable"), "info", ACTION_TOAST_SLOT);
            return;
          }
          openDownloadPicker({
            videoId: live.videoId,
            title: live.title || String(live.videoId),
            currentEp: live.ep,
            currentStreamUrl: resolveCopyableVideoUrl(live.rawPlayUrl, live.playUrl),
            episodes: live.episodes,
            preferHevc: live.preferHevc,
            preferQuality: live.qualityLabel,
            qualities: live.downloadQualities,
            selectedQualityValue: live.activeQualityValue,
          });
        }}
      >
        <IDownload size={26} className="text-white tsh" />
      </Button>
    </>
  );
}

type UseDesktopFeedExtParams = {
  isDesktop: boolean;
  active: boolean;
  paused: boolean;
  duration: number;
  rate: number;
  muted: boolean;
  volume: number;
  swipeEp: boolean;
  preferHevc: boolean;
  qualityPlan?: ResolvedQualityPlan;
  activeQuality?: ResolvedQualityOption | null;
  curId: number;
  curEp: number;
  kind: "video" | "post";
  meta: { title: string; cover?: string; author?: string; desc?: string; score?: number };
  liked: boolean;
  collected: boolean;
  likeCount: number;
  collectCount: number;
  episodes: Episode[];
  post?: Post;
  landscapeVideo: boolean;
  desktopPanelOpen?: boolean;
  canLines: boolean;
  sourceRev: string;
  canEpisodes: boolean;
  canComments: boolean;
  canSearch: boolean;
  videoRef: RefObject<VideoHandle | null>;
  playbackClock: PlaybackClock;
  pickEp: (ep: number) => void;
  toast?: (msg: string, icon?: Toast["icon"], tag?: string) => void;
};

export function useDesktopFeedExt({
  isDesktop,
  active,
  paused,
  duration,
  rate,
  muted,
  volume,
  swipeEp,
  preferHevc,
  qualityPlan,
  activeQuality,
  curId,
  curEp,
  kind,
  meta,
  liked,
  collected,
  likeCount,
  collectCount,
  episodes,
  post,
  landscapeVideo,
  desktopPanelOpen = false,
  canLines,
  sourceRev,
  canEpisodes,
  canComments,
  canSearch,
  videoRef,
  playbackClock,
  pickEp,
  toast,
}: UseDesktopFeedExtParams): {
  leftControls: ReactNode;
  infoControls: ReactNode;
  rightControls: ReactNode;
  stageOverlay: ReactNode;
} {
  const instanceId = useId();
  const { tab, railBucket, activeBucket, stack, pop, restoreToBucket } = useNavigation();
  const { addHistory } = useAccount();
  const { setMuted: syncMuted, setVolume: syncVolume } = usePlaybackAudio();
  const { activeSource, capabilities, lineEpoch } = useSourceState();
  const infoVisible = useVideoInfoVisible();
  const miniSession = useMiniSession();
  const restoreSeq = usePendingRestoreSeq();

  const lastPlayingTsRef = useRef(0);
  const lastPausedRef = useRef(paused);
  lastPausedRef.current = paused;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  const isTvEdition = import.meta.env.VITE_APP_EDITION === "tv";
  const enabled = isDesktop && !isMobile && !isTvEdition;

  const elSrc = videoRef.current?.el()?.getAttribute("src") ?? "";
  const rawPlayUrl = activeQuality?.url || qualityPlan?.url || post?.video_url || "";
  const playUrl = rawPlayUrl || resolveCopyableVideoUrl(elSrc);

  const isHomeFeed = railBucket === null && tab === "home" && stack.length === 0;
  const miniActiveHere = Boolean(miniSession && miniSession.videoId === curId);
  const homeMiniOverlayActive = enabled && active && isHomeFeed && Boolean(miniSession);
  const localPlaybackLockedByMini = enabled && active && Boolean(miniSession);

  useEffect(() => {
    if (active && !paused && playUrl) {
      lastPlayingTsRef.current = Date.now();
    } else if (paused) {
      lastPlayingTsRef.current = 0;
    }
  }, [active, paused, playUrl]);

  // Synchronous DOM-level hard-lock: while the standalone player window is active,
  // the underlying main-window <video> must never resume playback or emit audio
  // (e.g. from swipeEp preference sync, HLS manifest/recovery events, visibility, or mediaSession).
  useLayoutEffect(() => {
    if (!localPlaybackLockedByMini) return undefined;
    const handle = videoRef.current;
    const el = handle?.el() ?? null;
    const enforceSilentPause = () => {
      const curHandle = videoRef.current;
      const curEl = curHandle?.el() ?? el;
      curHandle?.pause("ext_mini_lock");
      if (curEl) {
        if (!curEl.muted) curEl.muted = true;
        if (!curEl.paused) curEl.pause();
      }
    };
    enforceSilentPause();
    if (!el) return undefined;
    const onMediaEvent = () => {
      enforceSilentPause();
    };
    el.addEventListener("play", onMediaEvent, true);
    el.addEventListener("playing", onMediaEvent, true);
    el.addEventListener("canplay", onMediaEvent, true);
    el.addEventListener("loadeddata", onMediaEvent, true);
    el.addEventListener("volumechange", onMediaEvent, true);
    return () => {
      el.removeEventListener("play", onMediaEvent, true);
      el.removeEventListener("playing", onMediaEvent, true);
      el.removeEventListener("canplay", onMediaEvent, true);
      el.removeEventListener("loadeddata", onMediaEvent, true);
      el.removeEventListener("volumechange", onMediaEvent, true);
      if (!getMiniSession()) {
        el.muted = mutedRef.current;
      }
    };
  }, [localPlaybackLockedByMini, curId, curEp, playUrl, swipeEp, paused, videoRef]);

  // Event-driven restore when returning from the standalone player window or fallback overlay.
  useEffect(() => {
    if (!enabled || !active || !curId) return undefined;
    const restore = peekPendingHomeRestore(curId);
    if (!restore) return undefined;
    if (restore.ep !== curEp) {
      pickEp(restore.ep);
      return undefined;
    }
    if (!playUrl) return undefined;

    clearPendingHomeRestore();
    const targetTime = Math.max(0, restore.timeSec);
    const targetRate = typeof restore.rate === "number" && Number.isFinite(restore.rate) && restore.rate > 0
      ? restore.rate
      : undefined;
    const autoplay = restore.autoplay;
    let settled = false;
    let disposed = false;
    let seekIssued = false;
    const timers: number[] = [];

    const el = videoRef.current?.el() ?? null;

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      for (const id of timers) window.clearTimeout(id);
      if (el) {
        el.removeEventListener("loadedmetadata", onMediaEvent);
        el.removeEventListener("canplay", onMediaEvent);
        el.removeEventListener("seeked", onMediaEvent);
      }
    };

    const apply = () => {
      if (disposed || settled) return;
      const handle = videoRef.current;
      const mediaEl = handle?.el();
      if (!handle || !mediaEl) return;

      if (mediaEl.muted !== mutedRef.current) {
        mediaEl.muted = mutedRef.current;
      }
      if (targetRate !== undefined && Math.abs(mediaEl.playbackRate - targetRate) > 0.01) {
        handle.rate(targetRate);
      }
      if (mediaEl.readyState >= 1) {
        if (!seekIssued && !mediaEl.seeking && Math.abs(mediaEl.currentTime - targetTime) > 1.0) {
          seekIssued = true;
          handle.seek(targetTime, "ext_mini_restore");
          playbackClock.publish(targetTime);
        }
        if (autoplay) {
          if (mediaEl.paused) handle.play("ext_mini_restore");
        } else if (!mediaEl.paused) {
          handle.pause("ext_mini_restore");
        }

        const timeMatched = !mediaEl.seeking && Math.abs(mediaEl.currentTime - targetTime) <= 1.5;
        const playMatched = autoplay ? !mediaEl.paused : mediaEl.paused;
        const rateMatched = targetRate === undefined || Math.abs(mediaEl.playbackRate - targetRate) <= 0.01;
        if (mediaEl.readyState >= 2 && (seekIssued || timeMatched) && playMatched && rateMatched) {
          settled = true;
          cleanup();
        }
      } else if (autoplay) {
        handle.play("ext_mini_restore");
      }
    };

    const onMediaEvent = () => {
      if (disposed || settled) return;
      apply();
    };

    if (el) {
      el.addEventListener("loadedmetadata", onMediaEvent);
      el.addEventListener("canplay", onMediaEvent);
      el.addEventListener("seeked", onMediaEvent);
    }

    apply();
    timers.push(window.setTimeout(apply, 180));
    timers.push(window.setTimeout(cleanup, 3200));

    return cleanup;
  }, [enabled, active, curId, curEp, playUrl, restoreSeq, pickEp, playbackClock, videoRef]);

  const topStackPage = stack.length > 0 ? stack[stack.length - 1] : null;
  const inStackedFeed = stack.some((p) => p.kind === "feed");

  useEffect(() => {
    if (!enabled || !active || curId <= 0 || !playUrl) {
      return;
    }
    const el = videoRef.current?.el();
    const rect = el?.getBoundingClientRect();
    const stageWidth = rect && rect.width > 120 ? Math.round(rect.width) : undefined;
    const stageHeight = rect && rect.height > 120 ? Math.round(rect.height) : undefined;
    const width = el?.videoWidth && el.videoWidth > 0 ? el.videoWidth : (landscapeVideo ? 16 : 9);
    const height = el?.videoHeight && el.videoHeight > 0 ? el.videoHeight : (landscapeVideo ? 9 : 16);

    const declaredQualities = qualityPlan?.mode === "declared"
      ? qualityPlan.options
        .filter((o) => o.kind === "stream" && o.url)
        .map((o) => ({
          id: o.id,
          label: o.label,
          url: o.url!,
          ...(o.badge ? { badge: o.badge } : undefined),
          ...(o.isAuto ? { isAuto: true } : undefined),
          ...(o.width ? { width: o.width } : undefined),
          ...(o.height ? { height: o.height } : undefined),
          ...(o.bandwidth ? { bandwidth: o.bandwidth } : undefined),
        }))
      : undefined;
    const legacyMain = qualityPlan?.mode === "legacy"
      ? qualityPlan.options.find((o) => o.id === "main")?.url
      : undefined;
    const legacyHevc = qualityPlan?.mode === "legacy"
      ? qualityPlan.options.find((o) => o.id === "hevc")?.url
      : undefined;
    const downloadQualityInfo = buildDownloadQualityOptions({
      qualityPlan,
      qualities: declaredQualities,
      mainUrl: legacyMain || qualityPlan?.url || playUrl,
      hevcUrl: legacyHevc,
    });

    const stackedDeck = topStackPage?.kind === "feed" && topStackPage.videoIds.length > 0
      ? topStackPage.videoIds
      : undefined;
    const homeDeck = !inStackedFeed ? getHomeFeedDeck() : [];
    const feedVideoIds = stackedDeck && stackedDeck.length > 0
      ? stackedDeck
      : homeDeck.length > 0
        ? homeDeck
        : [curId];

    registerLiveFeed({
      instanceId,
      videoId: curId,
      kind,
      title: meta.title || "",
      author: meta.author,
      desc: meta.desc,
      score: meta.score,
      coverUrl: meta.cover,
      ep: curEp,
      episodes,
      rawPlayUrl: rawPlayUrl || resolveCopyableVideoUrl(elSrc),
      playUrl,
      mainUrl: legacyMain || qualityPlan?.url || playUrl,
      hevcUrl: legacyHevc,
      qualities: declaredQualities,
      selectedQualityId: activeQuality?.id ?? qualityPlan?.active?.id ?? null,
      preferHevc,
      preferDirect: Boolean(capabilities.playback.mp4 && !capabilities.playback.hls),
      preferFlv: Boolean(capabilities.playback.flv && !capabilities.playback.hls && !capabilities.playback.mp4),
      qualityLabel: activeQuality?.label,
      downloadQualities: downloadQualityInfo.options,
      activeQualityValue: downloadQualityInfo.activeValue,
      swipeEp,
      canLines,
      sourceId: activeSource?.id ?? "",
      sourceRev,
      canDanmaku: Boolean(capabilities.playback.danmaku),
      liked,
      collected,
      likeCount,
      collectCount,
      canEpisodes,
      canComments,
      canSearch,
      width,
      height,
      stageWidth,
      stageHeight,
      landscapeVideo,
      rate,
      muted,
      volume,
      originKind: inStackedFeed ? "detail" : "home",
      lineEpoch,
      feedVideoIds,
      getCurrentTime: () => {
        const snap = playbackClock.getSnapshot();
        if (Number.isFinite(snap) && snap > 0) return snap;
        const tel = videoRef.current?.el();
        return tel && Number.isFinite(tel.currentTime) ? tel.currentTime : 0;
      },
      getDuration: () => {
        if (Number.isFinite(duration) && duration > 0) return duration;
        const tel = videoRef.current?.el();
        return tel && Number.isFinite(tel.duration) ? tel.duration : 0;
      },
      isPlaying: () => {
        if (lastPausedRef.current) return false;
        const tel = videoRef.current?.el();
        if (tel) return !tel.paused;
        return Date.now() - lastPlayingTsRef.current < 900;
      },
      pauseUnderlying: () => {
        videoRef.current?.pause("ext_mini_handoff");
      },
    });
  });

  useEffect(() => {
    return () => {
      unregisterLiveFeed(instanceId);
    };
  }, [instanceId]);

  if (!enabled) return { leftControls: null, infoControls: null, rightControls: null, stageOverlay: null };

  const handleReturnFromMini = () => {
    const activeMini = miniSession;
    const needsPushFeed = Boolean(activeMini && activeMini.videoId !== curId);
    const originPage = needsPushFeed ? consumePoppedOriginPage() : null;
    const targetBucket = activeMini?.originBucket ?? activeBucket;
    void closeMiniPlayerAsync({
      handBackToLive: true,
      onSaveHistory: (s: ExtPlayerLiveState) => {
        if (s.kind === "video" && s.videoId > 0 && s.duration > 0) {
          addHistory(s.videoId, s.ep, s.timeSec, s.duration);
        }
        // Call syncVolume BEFORE syncMuted because store.setVolume(v > 0) clears muted to false.
        if (Number.isFinite(s.volume) && s.volume >= 0 && s.volume <= 1) {
          syncVolume(s.volume);
        }
        syncMuted(Boolean(s.muted));
      },
    }).then((res) => {
      if (!needsPushFeed || !res) return;
      const deckFromOrigin = originPage?.kind === "feed" && originPage.videoIds.length > 0
        ? originPage.videoIds
        : activeMini?.feedVideoIds && activeMini.feedVideoIds.length > 0
          ? activeMini.feedVideoIds
          : activeMini?.originKind === "home"
            ? getHomeFeedDeck()
            : [];
      const foundIdx = deckFromOrigin.indexOf(res.videoId);
      restoreToBucket(activeMini?.originKind === "home" ? "home" : targetBucket, {
        kind: "feed",
        videoIds: foundIdx >= 0 ? deckFromOrigin : [res.videoId],
        index: foundIdx >= 0 ? foundIdx : 0,
        title: (originPage?.kind === "feed" ? originPage.title : "") || activeMini?.title || "",
        startEp: res.ep,
        startTime: res.timeSec,
      });
    });
  };

  const handlePopoutClick = () => {
    if (miniActiveHere) {
      handleReturnFromMini();
      return;
    }
    if (isDesktopMiniPipActive()) {
      void exitDesktopMiniPip({ restoreMaximized: false, restoreBounds: false });
    }
    if (getPortraitDockSnapshot().active) {
      void exitPortraitDock();
    }
    if (stack.length > 0) {
      const currentPage = stack[stack.length - 1] ?? null;
      const started = startMiniFromLive("manual", tab, stack.length, currentPage, activeBucket);
      if (started) {
        pop();
      }
    } else {
      startMiniFromLive("manual", tab, 0, null, activeBucket);
    }
  };

  return {
    leftControls: (
      <DesktopSeekStepButtons
        clock={playbackClock}
        duration={duration}
        disabled={!playUrl}
        onSeek={(t, src) => {
          videoRef.current?.seek(t, src);
          playbackClock.publish(t);
        }}
        onNotify={(msg) => toast?.(msg, "info", "playback-hint")}
      />
    ),
    infoControls: (
      <Button
        className={`player-control ext-player-btn ${infoVisible ? "is-on" : ""}`}
        aria-label={tr("ext.toggleVideoInfo")}
        aria-pressed={infoVisible}
        data-tooltip={infoVisible ? tr("ext.hideVideoInfo") : tr("ext.showVideoInfo")}
        onClick={() => toggleVideoInfoVisible()}
      >
        <IInfo size={18} />
      </Button>
    ),
    rightControls: (
      <Button
        className={`player-control ext-player-btn ext-popout-trigger-btn ${miniActiveHere ? "is-on" : ""}`}
        aria-label={tr("ext.miniPlayer")}
        aria-pressed={miniActiveHere}
        aria-keyshortcuts="P"
        data-tooltip={`${tr("ext.miniPlayer")} P`}
        onClick={handlePopoutClick}
      >
        <IMiniPlayer size={18} />
      </Button>
    ),
    stageOverlay: homeMiniOverlayActive && miniSession ? (
      <div
        className="ext-home-popout-overlay"
        style={desktopPanelOpen ? { right: "var(--desktop-dock-w, 372px)" } : undefined}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onWheel={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onTouchMove={(e) => e.stopPropagation()}
      >
        <div className="ext-home-popout-card">
          <span className="ext-home-popout-icon" aria-hidden="true">
            <IMiniPlayer size={30} />
          </span>
          <p className="ext-home-popout-title">{tr("ext.playingInMiniWindow")}</p>
          {miniSession.title && (
            <p className="ext-home-popout-sub clamp-1">{miniSession.title}</p>
          )}
          <Button
            type="button"
            className="ext-home-popout-btn pressable"
            onClick={handleReturnFromMini}
          >
            {tr("ext.returnToMainWindow")}
          </Button>
        </div>
      </div>
    ) : null,
  };
}

export function DesktopDownloadRailItem() {
  const activeCount = useActiveDownloadCount();
  const modal = useDownloadModalState();
  if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return null;

  return (
    <Button
      aria-label={tr("ext.downloadsNav")}
      title={tr("ext.downloadsNav")}
      className={`win-nav-item ${modal.open ? "is-selected" : ""}`}
      onClick={() => openDownloadQueue()}
    >
      <span className="win-nav-symbol relative">
        <IDownload size={21} strokeWidth={1.7} />
        {activeCount > 0 && (
          <span className="win-nav-badge">{activeCount > 99 ? "99+" : activeCount}</span>
        )}
      </span>
      <span className="win-nav-copy">{tr("ext.downloadsNav")}</span>
    </Button>
  );
}

export function DesktopInlineCopyUrlButton({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return null;

  return (
    <Button
      aria-label={tr("ext.copyVideoUrl")}
      title={copied ? tr("ext.videoUrlCopied") : tr("ext.copyVideoUrl")}
      className={`pressable ${copied ? "text-emerald-400" : ""}`}
      onClick={() => {
        void copyVideoUrl(url).then((ok) => {
          if (ok) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          }
        });
      }}
    >
      {copied ? <ICheck size={16} /> : <ILink size={16} />}
    </Button>
  );
}

export function DesktopExtPlaybackSettings() {
  const enabled = useDefaultStandalonePlayer();
  if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return null;

  return (
    <div className="ios-settings-row">
      <span className="ios-setting-icon"><IMiniPlayer size={16} /></span>
      <div className="flex-1 min-w-0">
        <div className="text-[14px] text-on">{tr("ext.defaultStandalonePlayer")}</div>
        <div className="text-[12px] text-mut">{tr("ext.defaultStandalonePlayerDesc")}</div>
      </div>
      <Toggle
        desktop
        on={enabled}
        onChange={setDefaultStandalonePlayer}
        label={tr("ext.defaultStandalonePlayer")}
      />
    </div>
  );
}

export function DesktopSourceHubRailItem() {
  const hub = useSourceHubState();
  const { sourceState } = useSourceState();

  if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return null;

  const installed = sourceState && sourceState !== "unsupported" ? sourceState.sources : [];
  const updatableCount = hub.items.length > 0 && installed.length > 0
    ? matchHubItemsWithInstalled(hub.items, installed).updatable.length
    : 0;

  return (
    <>
      <div className="ext-nav-divider" role="separator" aria-hidden="true" />
      <Button
        aria-label={tr("ext.sourceHubNav")}
        title={tr("ext.sourceHubNav")}
        className={`win-nav-item ${hub.open ? "is-selected" : ""}`}
        onClick={() => openSourceHub()}
      >
        <span className="win-nav-symbol relative">
          <ISourceHub size={20} strokeWidth={1.7} />
          {updatableCount > 0 && (
            <span className="win-nav-badge">{updatableCount > 99 ? "99+" : updatableCount}</span>
          )}
        </span>
        <span className="win-nav-copy">{tr("ext.sourceHubNav")}</span>
      </Button>
    </>
  );
}
