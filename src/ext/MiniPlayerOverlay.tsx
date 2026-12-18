import {
  useCallback, useEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { api } from "../shared/api/api";
import { tr } from "../shared/i18n";
import { useAccount, useNavigationActions, useSourceState } from "../shared/model/store";
import {
  ICheck, IChevL, IChevR, IClose, IExpand, ILink, IPauseF, IPlayF, IVol, IVolMute,
} from "../shared/ui/icons";
import {
  createPlaybackClock, PlaybackProgress, PlaybackTime, VideoSurface, type VideoHandle,
} from "../features/playback";
import { openDownloadPicker } from "./downloadStore";
import { IDownload, IMiniPlayer } from "./icons";
import {
  closeMiniPlayerAsync, computeMiniPlayerSize, getMiniLiveTime, setMiniLiveTime,
  setMiniPos, setMiniScale, toggleAutoMiniEnabled, updateMiniSession,
  useAutoMiniEnabled, useMiniPos, useMiniScale, useMiniSession,
} from "./miniPlayerStore";
import { copyVideoUrl } from "./videoUrl";

const VIEWPORT_MARGIN = 16;
const TOP_MARGIN = 44;

function clampPos(x: number, y: number, w: number, h: number, vw: number, vh: number) {
  const maxX = Math.max(VIEWPORT_MARGIN, vw - w - VIEWPORT_MARGIN);
  const maxY = Math.max(TOP_MARGIN, vh - h - VIEWPORT_MARGIN);
  return {
    x: Math.max(VIEWPORT_MARGIN, Math.min(maxX, Math.round(x))),
    y: Math.max(TOP_MARGIN, Math.min(maxY, Math.round(y))),
  };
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

export function MiniPlayerOverlay() {
  const session = useMiniSession();
  const scale = useMiniScale();
  const storedPos = useMiniPos();
  const autoMini = useAutoMiniEnabled();
  const { push, setTab } = useNavigationActions();
  const { addHistory } = useAccount();
  const { lineEpoch } = useSourceState();

  const videoRef = useRef<VideoHandle | null>(null);
  const clock = useMemo(() => createPlaybackClock(), []);
  const [viewport, setViewport] = useState(() => ({
    vw: typeof window !== "undefined" ? window.innerWidth : 1280,
    vh: typeof window !== "undefined" ? window.innerHeight : 720,
  }));
  const [paused, setPaused] = useState(session?.paused ?? false);
  const [duration, setDuration] = useState(session?.duration ?? 0);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [epLoading, setEpLoading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [scrubPct, setScrubPct] = useState<number | null>(null);

  const lastSavedRef = useRef(0);
  const scrubTrackRef = useRef<HTMLDivElement | null>(null);
  const dragOriginRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const resizeOriginRef = useRef<{
    pointerId: number;
    corner: "nw" | "se";
    startX: number;
    startY: number;
    origW: number;
    origH: number;
    origScale: number;
    origPosX: number;
    origPosY: number;
  } | null>(null);

  useEffect(() => {
    const onResize = () => {
      setViewport({ vw: window.innerWidth, vh: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!session) return;
    setPaused(session.paused);
    setDuration(session.duration);
    clock.publish(session.startTime);
  }, [session?.videoId, session?.ep, session?.playUrl]);

  const size = useMemo(() => {
    if (!session) return { width: 376, height: 212, ratio: 16 / 9 };
    return computeMiniPlayerSize(
      session.width,
      session.height,
      session.landscapeVideo,
      scale,
      viewport.vw,
      viewport.vh,
    );
  }, [session?.width, session?.height, session?.landscapeVideo, scale, viewport.vw, viewport.vh, session]);

  const pos = useMemo(() => {
    if (storedPos) {
      return clampPos(storedPos.x, storedPos.y, size.width, size.height, viewport.vw, viewport.vh);
    }
    return clampPos(
      viewport.vw - size.width - 20,
      viewport.vh - size.height - 20,
      size.width,
      size.height,
      viewport.vw,
      viewport.vh,
    );
  }, [storedPos, size.width, size.height, viewport.vw, viewport.vh]);

  const flushHistory = useCallback(
    (timeSec: number, durSec: number) => {
      if (!session || session.kind !== "video" || session.videoId <= 0 || durSec <= 0) return;
      addHistory(session.videoId, session.ep, timeSec, durSec);
    },
    [addHistory, session],
  );

  const flushRef = useRef({ session, duration, addHistory });
  flushRef.current = { session, duration, addHistory };
  useEffect(() => {
    return () => {
      const cur = flushRef.current;
      if (cur.session && cur.session.kind === "video" && cur.session.videoId > 0 && cur.duration > 0) {
        cur.addHistory(cur.session.videoId, cur.session.ep, getMiniLiveTime(), cur.duration);
      }
    };
  }, []);

  const handleTime = useCallback(
    (t: number) => {
      clock.publish(t);
      setMiniLiveTime(t);
      const now = Date.now();
      if (now - lastSavedRef.current >= 5000 && duration > 0) {
        lastSavedRef.current = now;
        flushHistory(t, duration);
      }
    },
    [clock, duration, flushHistory],
  );

  const handleDuration = useCallback(
    (d: number) => {
      if (Number.isFinite(d) && d > 0) {
        setDuration(d);
        updateMiniSession({ duration: d });
      }
    },
    [],
  );

  const switchEpisode = useCallback(
    async (delta: -1 | 1) => {
      if (!session || epLoading || session.episodes.length <= 1) return;
      const curIdx = session.episodes.findIndex((e) => e.ep_num === session.ep);
      if (curIdx < 0) return;
      const nextEpItem = session.episodes[curIdx + delta];
      if (!nextEpItem) return;

      flushHistory(getMiniLiveTime(), duration);
      setEpLoading(true);
      try {
        const info = await api.play(session.videoId, nextEpItem.ep_num, true);
        const url = pickUrlFromPlayInfo(info as unknown as Record<string, unknown>, session.preferHevc);
        if (url) {
          setMiniLiveTime(0);
          updateMiniSession({
            ep: nextEpItem.ep_num,
            rawPlayUrl: url,
            playUrl: url,
            startTime: 0,
            paused: false,
            duration: 0,
          });
        }
      } finally {
        setEpLoading(false);
      }
    },
    [duration, epLoading, flushHistory, session],
  );

  const handleClose = useCallback(() => {
    flushHistory(getMiniLiveTime(), duration);
    void closeMiniPlayerAsync({ handBackToLive: false });
  }, [duration, flushHistory]);

  const handleExpand = useCallback(async () => {
    if (!session) return;
    const t = getMiniLiveTime();
    flushHistory(t, duration);
    const snap = await closeMiniPlayerAsync({ handBackToLive: session.originKind === "home" || session.originKind === "detail" });
    if (!snap) return;
    if (session.kind === "post") {
      push({ kind: "post", id: session.videoId });
      return;
    }
    if (session.originKind === "detail") {
      push({
        kind: "feed",
        videoIds: [session.videoId],
        index: 0,
        title: session.title,
        startEp: snap.ep,
        startTime: snap.timeSec,
      });
    } else {
      setTab("home");
    }
  }, [duration, flushHistory, push, session, setTab]);

  const handleCopyUrl = useCallback(async () => {
    if (!session) return;
    const ok = await copyVideoUrl(session.rawPlayUrl, session.playUrl);
    if (ok) {
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1600);
    }
  }, [session]);

  const handleOpenDownload = useCallback(() => {
    if (!session) return;
    openDownloadPicker({
      videoId: session.videoId,
      title: session.title,
      currentEp: session.ep,
      currentStreamUrl: session.rawPlayUrl || session.playUrl,
      episodes: session.episodes,
      preferHevc: session.preferHevc,
      preferQuality: session.qualityLabel,
    });
  }, [session]);

  const onDragStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: pos.x,
      origY: pos.y,
    };
    setDragging(true);
  };

  const onDragMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragOriginRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const next = clampPos(
      drag.origX + (e.clientX - drag.startX),
      drag.origY + (e.clientY - drag.startY),
      size.width,
      size.height,
      viewport.vw,
      viewport.vh,
    );
    setMiniPos(next);
  };

  const onDragEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragOriginRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragOriginRef.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const startCornerResize = (corner: "nw" | "se") => (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeOriginRef.current = {
      pointerId: e.pointerId,
      corner,
      startX: e.clientX,
      startY: e.clientY,
      origW: size.width,
      origH: size.height,
      origScale: scale,
      origPosX: pos.x,
      origPosY: pos.y,
    };
    setResizing(true);
  };

  const moveCornerResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rs = resizeOriginRef.current;
    if (!rs || rs.pointerId !== e.pointerId) return;
    const dx = rs.corner === "se" ? e.clientX - rs.startX : rs.startX - e.clientX;
    const dy = rs.corner === "se" ? e.clientY - rs.startY : rs.startY - e.clientY;
    const widthRatio = (rs.origW + dx) / Math.max(1, rs.origW);
    const heightRatio = (rs.origH + dy) / Math.max(1, rs.origH);
    const factor = Math.abs(dx) >= Math.abs(dy) ? widthRatio : heightRatio;
    const nextScale = Math.max(0.65, Math.min(1.8, rs.origScale * factor));
    setMiniScale(nextScale, false);
    if (rs.corner === "nw" && session) {
      const nextSize = computeMiniPlayerSize(
        session.width,
        session.height,
        session.landscapeVideo,
        nextScale,
        viewport.vw,
        viewport.vh,
      );
      const rightEdge = rs.origPosX + rs.origW;
      const bottomEdge = rs.origPosY + rs.origH;
      setMiniPos(
        clampPos(
          rightEdge - nextSize.width,
          bottomEdge - nextSize.height,
          nextSize.width,
          nextSize.height,
          viewport.vw,
          viewport.vh,
        ),
      );
    }
  };

  const endCornerResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rs = resizeOriginRef.current;
    if (!rs || rs.pointerId !== e.pointerId) return;
    resizeOriginRef.current = null;
    setResizing(false);
    setMiniScale(scale, true);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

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
    videoRef.current?.seek(targetSec, "mini_scrub");
    clock.publish(targetSec);
    setMiniLiveTime(targetSec);
  };

  if (!session) return null;

  const epIdx = session.episodes.findIndex((e) => e.ep_num === session.ep);
  const canPrev = session.episodes.length > 1 && epIdx > 0;
  const canNext = session.episodes.length > 1 && epIdx >= 0 && epIdx < session.episodes.length - 1;
  const streamKey = `ext-mini:${lineEpoch}:${session.videoId}:${session.ep}`;

  return (
    <aside
      aria-label={tr("ext.miniPlayerTitle")}
      className={`ext-mini-player ${dragging ? "is-dragging" : ""} ${resizing ? "is-resizing" : ""} ${paused ? "is-paused" : ""} ${scrubPct !== null ? "is-scrubbing" : ""}`}
      style={{
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        width: `${size.width}px`,
        height: `${size.height}px`,
      }}
    >
      <div
        className="ext-mini-resize-nw"
        onPointerDown={startCornerResize("nw")}
        onPointerMove={moveCornerResize}
        onPointerUp={endCornerResize}
        onPointerCancel={endCornerResize}
      />
      <div
        className="ext-mini-resize-se"
        onPointerDown={startCornerResize("se")}
        onPointerMove={moveCornerResize}
        onPointerUp={endCornerResize}
        onPointerCancel={endCornerResize}
      />

      <div className="ext-mini-video-wrap">
        <VideoSurface
          ref={videoRef}
          src={session.playUrl}
          poster={session.coverUrl}
          autoPlay={!session.paused}
          active
          reportPortraitDock={false}
          muted={session.muted}
          volume={session.volume}
          rate={session.rate}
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
              updateMiniSession({ width: w, height: h, landscapeVideo: w > h });
            }
          }}
          onPlay={() => {
            setPaused(false);
            updateMiniSession({ paused: false });
          }}
          onPlaying={() => {
            setPaused(false);
            updateMiniSession({ paused: false });
          }}
          onPause={() => {
            setPaused(true);
            updateMiniSession({ paused: true });
          }}
          onEnded={() => {
            if (canNext) void switchEpisode(1);
          }}
        />

        {paused && (
          <div className="ext-mini-center-play">
            <button
              type="button"
              aria-label={tr("common.play")}
              onClick={() => videoRef.current?.play("mini_center")}
            >
              <IPlayF size={20} className="ml-0.5" />
            </button>
          </div>
        )}

        <div className="ext-mini-chrome">
          <div
            className="ext-mini-topbar"
            onPointerDown={onDragStart}
            onPointerMove={onDragMove}
            onPointerUp={onDragEnd}
            onPointerCancel={onDragEnd}
          >
            <div className="ext-mini-title-wrap">
              <span className="ext-mini-title">{session.title}</span>
              {session.episodes.length > 1 && (
                <span className="ext-mini-ep-badge">{tr("ext.epShort", session.ep)}</span>
              )}
            </div>
            <button
              type="button"
              className={`ext-mini-icon-btn ${autoMini ? "is-active" : ""}`}
              title={autoMini ? tr("ext.autoMiniOn") : tr("ext.autoMiniOff")}
              aria-label={tr("ext.autoMiniToggle")}
              aria-pressed={autoMini}
              onClick={() => toggleAutoMiniEnabled()}
            >
              <IMiniPlayer size={14} />
            </button>
            <button
              type="button"
              className="ext-mini-icon-btn"
              title={tr("ext.miniRestore")}
              aria-label={tr("ext.miniRestore")}
              onClick={handleExpand}
            >
              <IExpand size={14} />
            </button>
            <button
              type="button"
              className="ext-mini-icon-btn"
              title={tr("common.close")}
              aria-label={tr("common.close")}
              onClick={handleClose}
            >
              <IClose size={14} />
            </button>
          </div>

          <div className="ext-mini-bottom">
            <div
              ref={scrubTrackRef}
              className="ext-mini-scrub"
              onPointerDown={onScrubDown}
              onPointerMove={onScrubMove}
              onPointerUp={onScrubUp}
              onPointerCancel={onScrubUp}
            >
              <div className="ext-mini-scrub-track">
                <PlaybackProgress
                  clock={clock}
                  duration={duration}
                  preview={scrubPct}
                  className="h-full rounded-full"
                  style={{ background: "var(--p-accent, #ff8577)" }}
                />
              </div>
            </div>

            <div className="ext-mini-controls-row">
              <div className="ext-mini-controls-left">
                <button
                  type="button"
                  className="ext-mini-icon-btn"
                  title={paused ? tr("common.play") : tr("common.pause")}
                  aria-label={paused ? tr("common.play") : tr("common.pause")}
                  onClick={() => videoRef.current?.toggle()}
                >
                  {paused ? <IPlayF size={13} /> : <IPauseF size={13} />}
                </button>
                {session.episodes.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="ext-mini-icon-btn"
                      disabled={!canPrev || epLoading}
                      title={tr("ext.miniPrevEp")}
                      aria-label={tr("ext.miniPrevEp")}
                      onClick={() => void switchEpisode(-1)}
                    >
                      <IChevL size={14} />
                    </button>
                    <button
                      type="button"
                      className="ext-mini-icon-btn"
                      disabled={!canNext || epLoading}
                      title={tr("ext.miniNextEp")}
                      aria-label={tr("ext.miniNextEp")}
                      onClick={() => void switchEpisode(1)}
                    >
                      <IChevR size={14} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="ext-mini-icon-btn"
                  title={session.muted ? tr("feed.unmute") : tr("common.mute")}
                  aria-label={session.muted ? tr("feed.unmute") : tr("common.mute")}
                  onClick={() => updateMiniSession({ muted: !session.muted })}
                >
                  {session.muted ? <IVolMute size={14} /> : <IVol size={14} />}
                </button>
                <PlaybackTime clock={clock} duration={duration} className="ext-mini-time" />
              </div>

              <div className="ext-mini-controls-right">
                <button
                  type="button"
                  className={`ext-mini-icon-btn ${copiedUrl ? "is-copied" : ""}`}
                  title={tr("ext.copyVideoUrl")}
                  aria-label={tr("ext.copyVideoUrl")}
                  onClick={() => void handleCopyUrl()}
                >
                  {copiedUrl ? <ICheck size={14} /> : <ILink size={14} />}
                </button>
                <button
                  type="button"
                  className="ext-mini-icon-btn"
                  title={tr("ext.downloadVideo")}
                  aria-label={tr("ext.downloadVideo")}
                  onClick={handleOpenDownload}
                >
                  <IDownload size={14} />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
