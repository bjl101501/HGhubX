import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { isMobile } from "../shared/api/api";
import type { Episode, Post } from "../shared/api/types";
import { tr } from "../shared/i18n";
import { useNavigationStack } from "../shared/model/store";
import { Button } from "../shared/ui/ios/controls";
import { ICheck, IInfo, ILink } from "../shared/ui/icons";
import type { PlaybackClock, VideoHandle } from "../features/playback";
import type { ResolvedQualityOption, ResolvedQualityPlan } from "../features/playback/qualityPolicy";
import { openDownloadPicker, openDownloadQueue, useActiveDownloadCount, useDownloadModalState } from "./downloadStore";
import { IDownload, IMiniPlayer } from "./icons";
import {
  clearPendingHomeRestore, closeMiniPlayer, peekPendingHomeRestore,
  registerLiveFeed, startMiniFromLive, unregisterLiveFeed, useMiniSession,
} from "./miniPlayerStore";
import { toggleVideoInfoVisible, useVideoInfoVisible } from "./videoInfoStore";
import { copyVideoUrl, resolveCopyableVideoUrl } from "./videoUrl";

type UseDesktopFeedExtParams = {
  isDesktop: boolean;
  active: boolean;
  paused: boolean;
  duration: number;
  rate: number;
  muted: boolean;
  volume: number;
  preferHevc: boolean;
  qualityPlan?: ResolvedQualityPlan;
  activeQuality?: ResolvedQualityOption | null;
  curId: number;
  curEp: number;
  kind: "video" | "post";
  meta: { title: string; cover?: string };
  episodes: Episode[];
  post?: Post;
  landscapeVideo: boolean;
  videoRef: RefObject<VideoHandle | null>;
  playbackClock: PlaybackClock;
  pickEp: (ep: number) => void;
};

export function useDesktopFeedExt({
  isDesktop,
  active,
  paused,
  duration,
  rate,
  muted,
  volume,
  preferHevc,
  qualityPlan,
  activeQuality,
  curId,
  curEp,
  kind,
  meta,
  episodes,
  post,
  landscapeVideo,
  videoRef,
  playbackClock,
  pickEp,
}: UseDesktopFeedExtParams): ReactNode {
  const instanceId = useId();
  const { stack } = useNavigationStack();
  const infoVisible = useVideoInfoVisible();
  const miniSession = useMiniSession();
  const [copiedUrl, setCopiedUrl] = useState(false);

  const lastPlayingTsRef = useRef(0);
  const lastPausedRef = useRef(paused);
  lastPausedRef.current = paused;

  const isTvEdition = import.meta.env.VITE_APP_EDITION === "tv";
  const enabled = isDesktop && !isMobile && !isTvEdition;

  const elSrc = videoRef.current?.el()?.getAttribute("src") ?? "";
  const rawPlayUrl = activeQuality?.url || qualityPlan?.url || post?.video_url || "";
  const playUrl = rawPlayUrl || resolveCopyableVideoUrl(elSrc);

  useEffect(() => {
    if (active && !paused && playUrl) {
      lastPlayingTsRef.current = Date.now();
    }
  }, [active, paused, playUrl]);

  // Apply deferred episode/seek restore when returning from Mini-Player
  useEffect(() => {
    if (!enabled || !active || !curId) return;
    const restore = peekPendingHomeRestore(curId);
    if (!restore) return;
    if (restore.ep !== curEp) {
      pickEp(restore.ep);
      return;
    }
    clearPendingHomeRestore();
    const timer = window.setTimeout(() => {
      if (restore.timeSec > 0) {
        videoRef.current?.seek(restore.timeSec, "ext_mini_restore");
        playbackClock.publish(restore.timeSec);
      }
      if (restore.autoplay) {
        videoRef.current?.play("ext_mini_restore");
      }
    }, 120);
    return () => window.clearTimeout(timer);
  }, [enabled, active, curId, curEp, playUrl, pickEp, playbackClock, videoRef]);

  const inStackedFeed = stack.some((p) => p.kind === "feed");

  useEffect(() => {
    if (!enabled || !active || curId <= 0 || !playUrl) {
      return;
    }
    const el = videoRef.current?.el();
    const width = el?.videoWidth && el.videoWidth > 0 ? el.videoWidth : (landscapeVideo ? 16 : 9);
    const height = el?.videoHeight && el.videoHeight > 0 ? el.videoHeight : (landscapeVideo ? 9 : 16);

    registerLiveFeed({
      instanceId,
      videoId: curId,
      kind,
      title: meta.title || "",
      coverUrl: meta.cover,
      ep: curEp,
      episodes,
      rawPlayUrl: rawPlayUrl || resolveCopyableVideoUrl(elSrc),
      playUrl,
      hevcUrl: undefined,
      preferHevc,
      qualityLabel: activeQuality?.label,
      width,
      height,
      landscapeVideo,
      rate,
      muted,
      volume,
      originKind: inStackedFeed ? "detail" : "home",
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
        const tel = videoRef.current?.el();
        if (tel && !tel.paused) return true;
        if (!lastPausedRef.current) return true;
        return Date.now() - lastPlayingTsRef.current < 900;
      },
      pauseUnderlying: () => {
        videoRef.current?.pause("ext_mini_handoff");
      },
      resumeFromMini: (targetEp, timeSec, autoplay) => {
        if (targetEp !== curEp) {
          pickEp(targetEp);
          return;
        }
        clearPendingHomeRestore();
        if (timeSec > 0) {
          videoRef.current?.seek(timeSec, "ext_mini_restore");
          playbackClock.publish(timeSec);
        }
        if (autoplay) {
          videoRef.current?.play("ext_mini_restore");
        }
      },
    });
  });

  useEffect(() => {
    return () => {
      unregisterLiveFeed(instanceId);
    };
  }, [instanceId]);

  if (!enabled) return null;

  const miniActiveHere = Boolean(miniSession && miniSession.videoId === curId);

  return (
    <>
      <Button
        className={`player-control ext-player-btn ${copiedUrl ? "is-copied" : ""}`}
        aria-label={tr("ext.copyVideoUrl")}
        data-tooltip={copiedUrl ? tr("ext.videoUrlCopied") : tr("ext.copyVideoUrl")}
        onClick={() => {
          const curElSrc = videoRef.current?.el()?.getAttribute("src") ?? "";
          void copyVideoUrl(rawPlayUrl, curElSrc).then((ok) => {
            if (ok) {
              setCopiedUrl(true);
              window.setTimeout(() => setCopiedUrl(false), 1600);
            }
          });
        }}
      >
        {copiedUrl ? <ICheck size={18} /> : <ILink size={18} />}
      </Button>

      <Button
        className="player-control ext-player-btn"
        aria-label={tr("ext.downloadVideo")}
        data-tooltip={tr("ext.downloadVideo")}
        onClick={() => {
          const curElSrc = videoRef.current?.el()?.getAttribute("src") ?? "";
          openDownloadPicker({
            videoId: curId,
            title: meta.title || String(curId),
            currentEp: curEp,
            currentStreamUrl: resolveCopyableVideoUrl(rawPlayUrl, curElSrc),
            episodes,
            preferHevc,
            preferQuality: activeQuality?.label,
          });
        }}
      >
        <IDownload size={18} />
      </Button>

      <Button
        className={`player-control ext-player-btn ${infoVisible ? "is-active" : ""}`}
        aria-label={tr("ext.toggleVideoInfo")}
        aria-pressed={infoVisible}
        data-tooltip={infoVisible ? tr("ext.hideVideoInfo") : tr("ext.showVideoInfo")}
        onClick={() => toggleVideoInfoVisible()}
      >
        <IInfo size={18} />
      </Button>

      <Button
        className={`player-control ext-player-btn ${miniActiveHere ? "is-active" : ""}`}
        aria-label={tr("ext.miniPlayer")}
        aria-pressed={miniActiveHere}
        data-tooltip={tr("ext.miniPlayer")}
        onClick={() => {
          if (miniActiveHere) {
            closeMiniPlayer({ handBackToLive: true });
          } else {
            startMiniFromLive("manual", "home", stack.length);
          }
        }}
      >
        <IMiniPlayer size={18} />
      </Button>
    </>
  );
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
