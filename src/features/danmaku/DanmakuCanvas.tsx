import { useEffect, useRef, type RefObject } from "react";
import type { DanmakuItem } from "../../shared/api/types";
import { isNativePipActive, subscribeNativePip } from "../playback/nativePip";
import { DanmakuEngine, type DanmakuRenderStyle } from "./danmakuEngine";

export type DanmakuCanvasProps = {
  items: readonly DanmakuItem[];
  visible: boolean;
  offsetSec: number;
  style: DanmakuRenderStyle;
};

export function DanmakuCanvas({
  videoRef,
  active,
  items,
  visible,
  offsetSec,
  style,
}: DanmakuCanvasProps & {
  videoRef: RefObject<HTMLVideoElement | null>;
  active: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<DanmakuEngine | null>(null);
  const itemsRef = useRef(items);
  const styleRef = useRef(style);
  const offsetRef = useRef(offsetSec);
  const visibleRef = useRef(visible);
  const activeRef = useRef(active);
  itemsRef.current = items;
  styleRef.current = style;
  offsetRef.current = offsetSec;
  visibleRef.current = visible;
  activeRef.current = active;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = new DanmakuEngine(canvas, styleRef.current);
    engineRef.current = engine;
    const parent = canvas.parentElement;
    const updateSize = () => {
      if (!parent) return;
      engine.resize(parent.clientWidth, parent.clientHeight, window.devicePixelRatio || 1);
    };
    updateSize();
    const ro = typeof ResizeObserver === "function" && parent ? new ResizeObserver(updateSize) : null;
    if (ro && parent) ro.observe(parent);
    window.addEventListener("resize", updateSize);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updateSize);
      engine.clear();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    engineRef.current?.setStyle(style);
  }, [style]);

  useEffect(() => {
    const video = videoRef.current;
    engineRef.current?.setItems(items, video?.currentTime ?? 0, offsetRef.current);
  }, [items, videoRef]);

  useEffect(() => {
    const video = videoRef.current;
    engineRef.current?.setOffset(offsetSec, video?.currentTime ?? 0);
  }, [offsetSec, videoRef]);

  useEffect(() => {
    const video = videoRef.current;
    const engine = engineRef.current;
    if (!engine) return;
    if (!active || !visible || items.length === 0) {
      engine.clear();
      return;
    }

    let rafId = 0;
    let disposed = false;

    const canRun = () =>
      !disposed
      && activeRef.current
      && visibleRef.current
      && itemsRef.current.length > 0
      && typeof document !== "undefined"
      && !document.hidden
      && !isNativePipActive()
      && Boolean(video)
      && !video!.paused
      && !video!.ended;

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const drawStaticFrame = () => {
      if (!video || !visibleRef.current || !activeRef.current || document.hidden || isNativePipActive()) {
        engine.clear();
        return;
      }
      engine.tick(video.currentTime || 0, video.playbackRate || 1, performance.now(), false);
    };

    const loop = (now: number) => {
      if (!canRun() || !video) {
        rafId = 0;
        if (video && (video.paused || video.ended) && !document.hidden && !isNativePipActive()) {
          engine.tick(video.currentTime || 0, video.playbackRate || 1, now, false);
        }
        return;
      }
      engine.tick(video.currentTime || 0, video.playbackRate || 1, now, true);
      rafId = requestAnimationFrame(loop);
    };

    const startLoop = () => {
      if (rafId || !canRun()) return;
      rafId = requestAnimationFrame(loop);
    };

    const onSeeked = () => {
      if (!video) return;
      engine.resetAt(video.currentTime || 0);
      if (canRun()) startLoop();
      else drawStaticFrame();
    };
    const onPlay = () => startLoop();
    const onPause = () => {
      stopLoop();
      drawStaticFrame();
    };
    const onVis = () => {
      if (document.hidden) {
        stopLoop();
        engine.clear();
      } else {
        if (canRun()) startLoop();
        else drawStaticFrame();
      }
    };
    const unsubPip = subscribeNativePip((pip) => {
      if (pip) {
        stopLoop();
        engine.clear();
      } else if (canRun()) {
        startLoop();
      } else {
        drawStaticFrame();
      }
    });

    video?.addEventListener("play", onPlay);
    video?.addEventListener("playing", onPlay);
    video?.addEventListener("pause", onPause);
    video?.addEventListener("ended", onPause);
    video?.addEventListener("seeked", onSeeked);
    document.addEventListener("visibilitychange", onVis);

    if (canRun()) startLoop();
    else drawStaticFrame();

    return () => {
      disposed = true;
      stopLoop();
      unsubPip();
      video?.removeEventListener("play", onPlay);
      video?.removeEventListener("playing", onPlay);
      video?.removeEventListener("pause", onPause);
      video?.removeEventListener("ended", onPause);
      video?.removeEventListener("seeked", onSeeked);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, visible, items, videoRef]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="hg-danmaku-canvas"
    />
  );
}
