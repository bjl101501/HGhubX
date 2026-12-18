import { useSyncExternalStore } from "react";
import type { Episode } from "../shared/api/types";

const AUTO_MINI_STORAGE_KEY = "hghubx_ext_auto_mini";
const MINI_SCALE_STORAGE_KEY = "hghubx_ext_mini_scale";

export type LiveFeedPlayback = {
  instanceId: string;
  videoId: number;
  kind: "video" | "post";
  title: string;
  coverUrl?: string;
  ep: number;
  episodes: Episode[];
  rawPlayUrl: string;
  playUrl: string;
  hevcUrl?: string;
  preferHevc: boolean;
  qualityLabel?: string;
  width: number;
  height: number;
  landscapeVideo: boolean;
  rate: number;
  muted: boolean;
  volume: number;
  originKind: "home" | "detail";
  getCurrentTime: () => number;
  getDuration: () => number;
  isPlaying: () => boolean;
  pauseUnderlying: () => void;
  resumeFromMini?: (ep: number, timeSec: number, autoplay: boolean) => void;
};

export type MiniPlayerSession = {
  videoId: number;
  kind: "video" | "post";
  title: string;
  coverUrl?: string;
  ep: number;
  episodes: Episode[];
  rawPlayUrl: string;
  playUrl: string;
  hevcUrl?: string;
  preferHevc: boolean;
  qualityLabel?: string;
  width: number;
  height: number;
  landscapeVideo: boolean;
  startTime: number;
  paused: boolean;
  duration: number;
  rate: number;
  muted: boolean;
  volume: number;
  enteredMode: "auto" | "manual";
  originTab: string;
  originStackLen: number;
  originKind: "home" | "detail";
};

export type MiniPlayerPos = {
  x: number;
  y: number;
};

let livePlayback: LiveFeedPlayback | null = null;
let miniSession: MiniPlayerSession | null = null;
let miniLiveTime = 0;
let miniPos: MiniPlayerPos | null = null;

let autoMiniEnabled = (() => {
  try {
    return window.localStorage.getItem(AUTO_MINI_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
})();

let miniScale = (() => {
  try {
    const raw = Number(window.localStorage.getItem(MINI_SCALE_STORAGE_KEY));
    return Number.isFinite(raw) ? Math.max(0.65, Math.min(1.8, raw)) : 1;
  } catch {
    return 1;
  }
})();

const sessionListeners = new Set<() => void>();
const prefListeners = new Set<() => void>();

function notifySession(): void {
  for (const fn of sessionListeners) fn();
}

function notifyPrefs(): void {
  for (const fn of prefListeners) fn();
}

export function computeMiniPlayerSize(
  videoWidth: number,
  videoHeight: number,
  landscapeHint: boolean,
  scale: number,
  viewportW: number,
  viewportH: number,
): { width: number; height: number; ratio: number } {
  let rawRatio = 16 / 9;
  if (videoWidth > 0 && videoHeight > 0) {
    rawRatio = videoWidth / videoHeight;
  } else {
    rawRatio = landscapeHint ? 16 / 9 : 9 / 16;
  }
  const ratio = Math.max(9 / 21, Math.min(21 / 9, rawRatio));
  const clampedScale = Math.max(0.65, Math.min(1.8, scale));

  let width: number;
  let height: number;
  if (ratio >= 1.05) {
    width = Math.round(376 * clampedScale);
    height = Math.round(width / ratio);
  } else if (ratio <= 0.95) {
    height = Math.round(396 * clampedScale);
    width = Math.round(height * ratio);
  } else {
    width = Math.round(296 * clampedScale);
    height = Math.round(width / ratio);
  }

  const maxW = Math.max(200, viewportW - 32);
  const maxH = Math.max(200, viewportH - 88);
  const minW = ratio >= 1 ? 260 : 180;
  const minH = ratio < 1 ? 240 : 148;

  if (width > maxW || height > maxH) {
    const shrink = Math.min(maxW / width, maxH / height);
    width = Math.max(160, Math.round(width * shrink));
    height = Math.max(160, Math.round(height * shrink));
  } else if (width < minW || height < minH) {
    const grow = Math.max(minW / width, minH / height);
    const grownW = Math.round(width * grow);
    const grownH = Math.round(height * grow);
    if (grownW <= maxW && grownH <= maxH) {
      width = grownW;
      height = grownH;
    }
  }

  return { width, height, ratio };
}

let recentlyUnmounted: { snap: LiveFeedPlayback; frozenTime: number; frozenDur: number; frozenPlaying: boolean; at: number } | null = null;

export function registerLiveFeed(snapshot: LiveFeedPlayback): void {
  livePlayback = snapshot;
  if (recentlyUnmounted?.snap.videoId === snapshot.videoId) {
    recentlyUnmounted = null;
  }
}

export function unregisterLiveFeed(instanceId: string): void {
  if (livePlayback?.instanceId === instanceId) {
    const cur = livePlayback;
    recentlyUnmounted = {
      snap: cur,
      frozenTime: Math.max(0, cur.getCurrentTime()),
      frozenDur: Math.max(0, cur.getDuration()),
      frozenPlaying: cur.isPlaying(),
      at: Date.now(),
    };
    livePlayback = null;
  }
}

export function getLivePlayback(): LiveFeedPlayback | null {
  if (livePlayback) return livePlayback;
  if (recentlyUnmounted && Date.now() - recentlyUnmounted.at < 600) {
    return recentlyUnmounted.snap;
  }
  return null;
}

export function canAutoPromoteLiveToMini(): boolean {
  if (livePlayback) {
    return livePlayback.isPlaying() || (livePlayback.originKind === "detail" && livePlayback.getCurrentTime() > 1);
  }
  if (recentlyUnmounted && Date.now() - recentlyUnmounted.at < 600) {
    return recentlyUnmounted.frozenPlaying
      || (recentlyUnmounted.snap.originKind === "detail" && recentlyUnmounted.frozenTime > 1);
  }
  return false;
}

export function getMiniSession(): MiniPlayerSession | null {
  return miniSession;
}

export function getMiniLiveTime(): number {
  return miniLiveTime;
}

export function setMiniLiveTime(t: number): void {
  if (Number.isFinite(t) && t >= 0) {
    miniLiveTime = t;
  }
}

export function startMiniFromLive(
  enteredMode: "auto" | "manual",
  originTab: string,
  originStackLen: number,
): boolean {
  const recent = !livePlayback && recentlyUnmounted && Date.now() - recentlyUnmounted.at < 600
    ? recentlyUnmounted
    : null;
  const src = livePlayback ?? recent?.snap ?? null;
  if (!src || !src.playUrl || src.videoId <= 0) return false;
  const curTime = recent ? recent.frozenTime : Math.max(0, src.getCurrentTime());
  const curDur = recent ? recent.frozenDur : Math.max(0, src.getDuration());
  const wasPlaying = recent ? recent.frozenPlaying : src.isPlaying();
  src.pauseUnderlying();
  recentlyUnmounted = null;
  miniLiveTime = curTime;
  miniSession = {
    videoId: src.videoId,
    kind: src.kind,
    title: src.title,
    coverUrl: src.coverUrl,
    ep: src.ep,
    episodes: src.episodes,
    rawPlayUrl: src.rawPlayUrl,
    playUrl: src.playUrl,
    hevcUrl: src.hevcUrl,
    preferHevc: src.preferHevc,
    qualityLabel: src.qualityLabel,
    width: src.width,
    height: src.height,
    landscapeVideo: src.landscapeVideo,
    startTime: curTime,
    paused: enteredMode === "auto" ? false : !wasPlaying,
    duration: curDur,
    rate: src.rate,
    muted: src.muted,
    volume: src.volume,
    enteredMode,
    originTab,
    originStackLen,
    originKind: src.originKind,
  };
  notifySession();
  return true;
}

export function updateMiniSession(patch: Partial<MiniPlayerSession>): void {
  if (!miniSession) return;
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof MiniPlayerSession>) {
    if (patch[key] !== undefined && miniSession[key] !== patch[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  miniSession = { ...miniSession, ...patch };
  notifySession();
}

export type PendingHomeRestore = {
  videoId: number;
  ep: number;
  timeSec: number;
  autoplay: boolean;
  at: number;
};

let pendingHomeRestore: PendingHomeRestore | null = null;

export function peekPendingHomeRestore(videoId: number): PendingHomeRestore | null {
  if (!pendingHomeRestore || pendingHomeRestore.videoId !== videoId) return null;
  if (Date.now() - pendingHomeRestore.at > 10_000) {
    pendingHomeRestore = null;
    return null;
  }
  return pendingHomeRestore;
}

export function clearPendingHomeRestore(): void {
  pendingHomeRestore = null;
}

export function closeMiniPlayer(opts?: { handBackToLive?: boolean }): {
  videoId: number;
  ep: number;
  timeSec: number;
  paused: boolean;
} | null {
  const cur = miniSession;
  if (!cur) return null;
  const resumeInfo = {
    videoId: cur.videoId,
    ep: cur.ep,
    timeSec: Math.max(0, miniLiveTime || cur.startTime),
    paused: cur.paused,
  };
  miniSession = null;
  notifySession();

  if (opts?.handBackToLive) {
    pendingHomeRestore = {
      videoId: resumeInfo.videoId,
      ep: resumeInfo.ep,
      timeSec: resumeInfo.timeSec,
      autoplay: !resumeInfo.paused,
      at: Date.now(),
    };
    if (livePlayback && livePlayback.videoId === resumeInfo.videoId) {
      livePlayback.resumeFromMini?.(resumeInfo.ep, resumeInfo.timeSec, !resumeInfo.paused);
    }
  }
  return resumeInfo;
}

export function getAutoMiniEnabled(): boolean {
  return autoMiniEnabled;
}

export function setAutoMiniEnabled(next: boolean): void {
  if (autoMiniEnabled === next) return;
  autoMiniEnabled = next;
  try {
    window.localStorage.setItem(AUTO_MINI_STORAGE_KEY, next ? "1" : "0");
  } catch {
    // Ignore storage errors.
  }
  notifyPrefs();
}

export function toggleAutoMiniEnabled(): boolean {
  const next = !autoMiniEnabled;
  setAutoMiniEnabled(next);
  return next;
}

export function getMiniScale(): number {
  return miniScale;
}

export function setMiniScale(next: number, persist = true): void {
  const clamped = Math.max(0.65, Math.min(1.8, Math.round(next * 100) / 100));
  if (Math.abs(miniScale - clamped) < 0.005) return;
  miniScale = clamped;
  if (persist) {
    try {
      window.localStorage.setItem(MINI_SCALE_STORAGE_KEY, String(clamped));
    } catch {
      // Ignore storage errors.
    }
  }
  notifyPrefs();
}

export function getMiniPos(): MiniPlayerPos | null {
  return miniPos;
}

export function setMiniPos(next: MiniPlayerPos | null): void {
  miniPos = next;
  notifyPrefs();
}

function subscribeSession(fn: () => void): () => void {
  sessionListeners.add(fn);
  return () => {
    sessionListeners.delete(fn);
  };
}

function subscribePrefs(fn: () => void): () => void {
  prefListeners.add(fn);
  return () => {
    prefListeners.delete(fn);
  };
}

export function useMiniSession(): MiniPlayerSession | null {
  return useSyncExternalStore(subscribeSession, getMiniSession, getMiniSession);
}

export function useAutoMiniEnabled(): boolean {
  return useSyncExternalStore(subscribePrefs, getAutoMiniEnabled, getAutoMiniEnabled);
}

export function useMiniScale(): number {
  return useSyncExternalStore(subscribePrefs, getMiniScale, getMiniScale);
}

export function useMiniPos(): MiniPlayerPos | null {
  return useSyncExternalStore(subscribePrefs, getMiniPos, getMiniPos);
}
