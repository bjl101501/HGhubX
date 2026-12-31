import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { api, isMobile } from "../shared/api/api";
import type { Detail, Episode, PlayInfo, PlayQuality } from "../shared/api/types";
import type { NavBucket, Page } from "../shared/model/store";
import type { DownloadQualityOption } from "./downloadStore";
import { tr } from "../shared/i18n";

const AUTO_MINI_STORAGE_KEY = "hghubx_ext_auto_mini";
const MINI_SCALE_STORAGE_KEY = "hghubx_ext_mini_scale";
const POPOUT_PINNED_STORAGE_KEY = "hghubx_ext_popout_pinned";
const DEFAULT_STANDALONE_STORAGE_KEY = "hghubx_ext_default_standalone_player";

export function isNativeExtPlayerSupported(): boolean {
  return (
    typeof window !== "undefined"
    && "__TAURI_INTERNALS__" in window
    && !isMobile
    && import.meta.env.VITE_APP_EDITION !== "tv"
  );
}

export type LiveFeedPlayback = {
  instanceId: string;
  videoId: number;
  kind: "video" | "post";
  title: string;
  author?: string;
  desc?: string;
  score?: number;
  coverUrl?: string;
  ep: number;
  episodes: Episode[];
  rawPlayUrl: string;
  playUrl: string;
  mainUrl?: string;
  hevcUrl?: string;
  qualities?: PlayQuality[];
  selectedQualityId?: string | null;
  preferHevc: boolean;
  preferDirect?: boolean;
  preferFlv?: boolean;
  qualityLabel?: string;
  downloadQualities?: DownloadQualityOption[];
  activeQualityValue?: string;
  swipeEp: boolean;
  canLines: boolean;
  sourceId?: string;
  sourceRev: string;
  canDanmaku?: boolean;
  liked: boolean;
  collected: boolean;
  likeCount: number;
  collectCount: number;
  canEpisodes: boolean;
  canComments: boolean;
  canSearch: boolean;
  width: number;
  height: number;
  stageWidth?: number;
  stageHeight?: number;
  landscapeVideo: boolean;
  rate: number;
  muted: boolean;
  volume: number;
  originKind: "home" | "detail";
  lineEpoch: number;
  feedVideoIds?: number[];
  getCurrentTime: () => number;
  getDuration: () => number;
  isPlaying: () => boolean;
  pauseUnderlying: () => void;
};

export type MiniPlayerSession = {
  videoId: number;
  kind: "video" | "post";
  title: string;
  author?: string;
  desc?: string;
  score?: number;
  coverUrl?: string;
  ep: number;
  episodes: Episode[];
  rawPlayUrl: string;
  playUrl: string;
  mainUrl?: string;
  hevcUrl?: string;
  qualities?: PlayQuality[];
  selectedQualityId?: string | null;
  preferHevc: boolean;
  preferDirect?: boolean;
  preferFlv?: boolean;
  qualityLabel?: string;
  downloadQualities?: DownloadQualityOption[];
  activeQualityValue?: string;
  swipeEp: boolean;
  canLines: boolean;
  sourceId?: string;
  sourceRev: string;
  canDanmaku?: boolean;
  liked: boolean;
  collected: boolean;
  likeCount: number;
  collectCount: number;
  canEpisodes: boolean;
  canComments: boolean;
  canSearch: boolean;
  width: number;
  height: number;
  stageWidth?: number;
  stageHeight?: number;
  landscapeVideo: boolean;
  startTime: number;
  paused: boolean;
  duration: number;
  rate: number;
  muted: boolean;
  volume: number;
  enteredMode: "auto" | "manual";
  originTab: string;
  originBucket: NavBucket;
  originStackLen: number;
  originKind: "home" | "detail";
  lineEpoch: number;
  feedVideoIds?: number[];
  deferReveal?: boolean;
  hostHydrating?: boolean;
};

export type ExtPlayerSessionPayload = MiniPlayerSession & {
  windowTitle: string;
  alwaysOnTop: boolean;
  openSeq?: number;
};

export type ExtPlayerLiveState = {
  videoId: number;
  kind: "video" | "post";
  title: string;
  ep: number;
  timeSec: number;
  duration: number;
  paused: boolean;
  rate: number;
  muted: boolean;
  volume: number;
  originTab: string;
  originBucket?: NavBucket;
  originStackLen: number;
  originKind: "home" | "detail";
  enteredMode: "auto" | "manual";
};

export type MiniPlayerPos = {
  x: number;
  y: number;
};

let livePlayback: LiveFeedPlayback | null = null;
let miniSession: MiniPlayerSession | null = null;
let poppedOriginPage: Page | null = null;
let miniLiveTime = 0;
let miniPos: MiniPlayerPos | null = null;
let extWindowOpSeq = 0;
let extWindowQueue: Promise<unknown> = Promise.resolve();

let autoMiniEnabled = (() => {
  try {
    return window.localStorage.getItem(AUTO_MINI_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
})();

let popoutPinned = (() => {
  try {
    return window.localStorage.getItem(POPOUT_PINNED_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
})();

let defaultStandalonePlayer = (() => {
  try {
    return window.localStorage.getItem(DEFAULT_STANDALONE_STORAGE_KEY) === "1";
  } catch {
    return false;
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
const restoreListeners = new Set<() => void>();
const liveListeners = new Set<() => void>();

function notifySession(): void {
  for (const fn of sessionListeners) fn();
}

function notifyPrefs(): void {
  for (const fn of prefListeners) fn();
}

function notifyRestore(): void {
  for (const fn of restoreListeners) fn();
}

function notifyLive(): void {
  for (const fn of liveListeners) fn();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (ev) => {
    if (ev.key === AUTO_MINI_STORAGE_KEY) {
      const next = ev.newValue !== "0";
      if (autoMiniEnabled !== next) {
        autoMiniEnabled = next;
        notifyPrefs();
      }
    } else if (ev.key === POPOUT_PINNED_STORAGE_KEY) {
      const next = ev.newValue !== "0";
      if (popoutPinned !== next) {
        popoutPinned = next;
        notifyPrefs();
      }
    } else if (ev.key === DEFAULT_STANDALONE_STORAGE_KEY) {
      const next = ev.newValue === "1";
      if (defaultStandalonePlayer !== next) {
        defaultStandalonePlayer = next;
        notifyPrefs();
      }
    }
  });
}

export function formatExtWindowTitle(title: string, ep: number, totalEps: number): string {
  const cleanTitle = title.trim() || "HGhubX";
  if (totalEps > 1) {
    return `${cleanTitle} · ${tr("ext.epShort", ep)}`;
  }
  return cleanTitle;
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
    width = Math.round(400 * clampedScale);
    height = Math.round(width / ratio);
  } else if (ratio <= 0.95) {
    height = Math.round(420 * clampedScale);
    width = Math.round(height * ratio);
  } else {
    width = Math.round(320 * clampedScale);
    height = Math.round(width / ratio);
  }

  const maxW = Math.max(220, viewportW - 32);
  const maxH = Math.max(220, viewportH - 88);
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
  const prev = livePlayback;
  livePlayback = snapshot;
  if (recentlyUnmounted?.snap.videoId === snapshot.videoId) {
    recentlyUnmounted = null;
  }
  if (
    !prev
    || prev.videoId !== snapshot.videoId
    || prev.ep !== snapshot.ep
    || prev.playUrl !== snapshot.playUrl
    || prev.rawPlayUrl !== snapshot.rawPlayUrl
    || prev.title !== snapshot.title
    || prev.episodes.length !== snapshot.episodes.length
  ) {
    notifyLive();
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
    notifyLive();
  }
}

export function getLivePlayback(): LiveFeedPlayback | null {
  if (livePlayback) return livePlayback;
  if (recentlyUnmounted && Date.now() - recentlyUnmounted.at < 800) {
    return recentlyUnmounted.snap;
  }
  return null;
}

export function canAutoPromoteLiveToMini(): boolean {
  if (livePlayback) {
    return livePlayback.isPlaying();
  }
  if (recentlyUnmounted && Date.now() - recentlyUnmounted.at < 800) {
    return recentlyUnmounted.frozenPlaying;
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

let homeFeedDeck: number[] = [];
let homeFeedLoadMore: (() => void) | null = null;
const homeDeckListeners = new Set<(ids: number[]) => void>();

export function registerHomeFeedDeck(ids: number[], onNeedMore: () => void): () => void {
  const next = Array.isArray(ids) ? ids.filter((id) => Number.isFinite(id) && id > 0) : [];
  const changed = next.length !== homeFeedDeck.length || next.some((id, i) => id !== homeFeedDeck[i]);
  homeFeedDeck = next;
  homeFeedLoadMore = onNeedMore;
  if (changed) {
    for (const fn of homeDeckListeners) fn(homeFeedDeck);
  }
  return () => {
    if (homeFeedLoadMore === onNeedMore) {
      homeFeedLoadMore = null;
    }
  };
}

export function getHomeFeedDeck(): number[] {
  return homeFeedDeck;
}

export function requestMoreHomeFeed(): void {
  homeFeedLoadMore?.();
}

export function subscribeHomeFeedDeck(fn: (ids: number[]) => void): () => void {
  homeDeckListeners.add(fn);
  return () => {
    homeDeckListeners.delete(fn);
  };
}

export function setPoppedOriginPage(page: Page | null): void {
  poppedOriginPage = page;
}

export function consumePoppedOriginPage(): Page | null {
  const page = poppedOriginPage;
  poppedOriginPage = null;
  return page;
}

export function clearMiniSessionFromExternal(): void {
  extWindowOpSeq += 1;
  poppedOriginPage = null;
  if (!miniSession) return;
  miniSession = null;
  notifySession();
}

export function startMiniFromLive(
  enteredMode: "auto" | "manual",
  originTab: string,
  originStackLen: number,
  originPage?: Page | null,
  originBucket?: NavBucket,
): boolean {
  const recent = !livePlayback && recentlyUnmounted && Date.now() - recentlyUnmounted.at < 800
    ? recentlyUnmounted
    : null;
  const src = livePlayback ?? recent?.snap ?? null;
  if (!src || !src.playUrl || src.videoId <= 0) return false;
  const curTime = recent ? recent.frozenTime : Math.max(0, src.getCurrentTime());
  const curDur = recent ? recent.frozenDur : Math.max(0, src.getDuration());
  const wasPlaying = recent ? recent.frozenPlaying : src.isPlaying();

  // Only pause the live feed when the user stays on the playback view ("manual" popout).
  // During "auto" route-leave handoff, suspending naturally pauses playback without
  // overwriting usePlaybackActivity's wanted intent to false.
  if (enteredMode === "manual") {
    src.pauseUnderlying();
  }
  recentlyUnmounted = null;
  poppedOriginPage = originPage ?? null;
  miniLiveTime = curTime;
  const resolvedOriginBucket: NavBucket = originBucket
    ?? (originTab === "search" || originTab === "category" || originTab === "profile" || originTab === "ranks" || originTab === "settings"
      ? originTab
      : "home");

  const resolvedDeck = src.feedVideoIds && src.feedVideoIds.length > 0
    ? src.feedVideoIds
    : originPage?.kind === "feed" && originPage.videoIds.length > 0
      ? originPage.videoIds
      : src.originKind === "home" && homeFeedDeck.length > 0
        ? homeFeedDeck
        : [src.videoId];

  const nextSession: MiniPlayerSession = {
    videoId: src.videoId,
    kind: src.kind,
    title: src.title,
    author: src.author,
    desc: src.desc,
    score: src.score,
    coverUrl: src.coverUrl,
    ep: src.ep,
    episodes: src.episodes,
    rawPlayUrl: src.rawPlayUrl,
    playUrl: src.playUrl,
    mainUrl: src.mainUrl,
    hevcUrl: src.hevcUrl,
    qualities: src.qualities,
    selectedQualityId: src.selectedQualityId,
    preferHevc: src.preferHevc,
    preferDirect: src.preferDirect,
    preferFlv: src.preferFlv,
    qualityLabel: src.qualityLabel,
    swipeEp: src.swipeEp,
    canLines: src.canLines,
    sourceId: src.sourceId,
    sourceRev: src.sourceRev,
    canDanmaku: src.canDanmaku,
    liked: src.liked,
    collected: src.collected,
    likeCount: src.likeCount,
    collectCount: src.collectCount,
    canEpisodes: src.canEpisodes,
    canComments: src.canComments,
    canSearch: src.canSearch,
    width: src.width,
    height: src.height,
    stageWidth: src.stageWidth,
    stageHeight: src.stageHeight,
    landscapeVideo: src.landscapeVideo,
    startTime: curTime,
    paused: !wasPlaying,
    duration: curDur,
    rate: src.rate,
    muted: src.muted,
    volume: src.volume,
    enteredMode,
    originTab,
    originBucket: resolvedOriginBucket,
    originStackLen,
    originKind: src.originKind,
    lineEpoch: src.lineEpoch,
    feedVideoIds: resolvedDeck,
    deferReveal: !(src.width > 16 && src.height > 16),
  };

  miniSession = nextSession;
  notifySession();

  if (isNativeExtPlayerSupported()) {
    const payload: ExtPlayerSessionPayload = {
      ...nextSession,
      windowTitle: formatExtWindowTitle(nextSession.title, nextSession.ep, nextSession.episodes.length),
      alwaysOnTop: popoutPinned,
    };
    const mySeq = ++extWindowOpSeq;
    extWindowQueue = extWindowQueue
      .catch(() => {})
      .then(() => {
        if (extWindowOpSeq !== mySeq) return;
        return invoke("ext_player_open", { payload });
      })
      .catch(() => {
        // Keep miniSession active so the fallback overlay can still render if window creation failed.
      });
  }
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
  rate?: number;
  at: number;
};

let pendingHomeRestore: PendingHomeRestore | null = null;
let pendingRestoreSeq = 0;
let handbackRedirectBypass: { videoId: number; at: number } | null = null;

export function queuePendingRestore(target: Omit<PendingHomeRestore, "at">): void {
  const now = Date.now();
  pendingHomeRestore = {
    videoId: target.videoId,
    ep: target.ep,
    timeSec: Math.max(0, target.timeSec),
    autoplay: target.autoplay,
    ...(typeof target.rate === "number" && Number.isFinite(target.rate) && target.rate > 0 ? { rate: target.rate } : undefined),
    at: now,
  };
  handbackRedirectBypass = { videoId: target.videoId, at: now };
  pendingRestoreSeq += 1;
  notifyRestore();
}

export function consumeHandbackRedirectBypass(videoId: number): boolean {
  if (!handbackRedirectBypass) return false;
  if (Date.now() - handbackRedirectBypass.at > 2500) {
    handbackRedirectBypass = null;
    return false;
  }
  if (handbackRedirectBypass.videoId !== videoId) return false;
  handbackRedirectBypass = null;
  return true;
}

export function peekPendingHomeRestore(videoId: number): PendingHomeRestore | null {
  if (!pendingHomeRestore || pendingHomeRestore.videoId !== videoId) return null;
  if (Date.now() - pendingHomeRestore.at > 15_000) {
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
  poppedOriginPage = null;
  notifySession();

  if (opts?.handBackToLive) {
    queuePendingRestore({
      videoId: resumeInfo.videoId,
      ep: resumeInfo.ep,
      timeSec: resumeInfo.timeSec,
      autoplay: !resumeInfo.paused,
    });
  }
  return resumeInfo;
}

export async function closeMiniPlayerAsync(opts?: {
  handBackToLive?: boolean;
  onSaveHistory?: (state: ExtPlayerLiveState) => void;
}): Promise<{
  videoId: number;
  ep: number;
  timeSec: number;
  paused: boolean;
} | null> {
  const cur = miniSession;
  if (!isNativeExtPlayerSupported()) {
    return closeMiniPlayer(opts);
  }
  extWindowOpSeq += 1;
  miniSession = null;
  poppedOriginPage = null;
  notifySession();

  const closePromise = extWindowQueue
    .catch(() => {})
    .then(() => invoke<ExtPlayerLiveState | null>("ext_player_close", {
      handback: Boolean(opts?.handBackToLive),
    }));
  extWindowQueue = closePromise.catch(() => {});

  try {
    const live = await closePromise;
    if (live) {
      opts?.onSaveHistory?.(live);
      if (opts?.handBackToLive) {
        queuePendingRestore({
          videoId: live.videoId,
          ep: live.ep,
          timeSec: live.timeSec,
          autoplay: !live.paused,
        });
      }
      return {
        videoId: live.videoId,
        ep: live.ep,
        timeSec: live.timeSec,
        paused: live.paused,
      };
    }
  } catch {
    // Fallback to cached local session info below.
  }

  if (!cur) return null;
  const fallback = {
    videoId: cur.videoId,
    ep: cur.ep,
    timeSec: Math.max(0, miniLiveTime || cur.startTime),
    paused: cur.paused,
  };
  if (opts?.handBackToLive) {
    queuePendingRestore({
      videoId: fallback.videoId,
      ep: fallback.ep,
      timeSec: fallback.timeSec,
      autoplay: !fallback.paused,
    });
  }
  return fallback;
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

export function getPopoutPinned(): boolean {
  return popoutPinned;
}

export function setPopoutPinned(next: boolean): void {
  if (popoutPinned === next) return;
  popoutPinned = next;
  try {
    window.localStorage.setItem(POPOUT_PINNED_STORAGE_KEY, next ? "1" : "0");
  } catch {
    // Ignore storage errors.
  }
  notifyPrefs();
}

export function togglePopoutPinned(): boolean {
  const next = !popoutPinned;
  setPopoutPinned(next);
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

function subscribeRestore(fn: () => void): () => void {
  restoreListeners.add(fn);
  return () => {
    restoreListeners.delete(fn);
  };
}

export function useMiniSession(): MiniPlayerSession | null {
  return useSyncExternalStore(subscribeSession, getMiniSession, getMiniSession);
}

export function useAutoMiniEnabled(): boolean {
  return useSyncExternalStore(subscribePrefs, getAutoMiniEnabled, getAutoMiniEnabled);
}

export function usePopoutPinned(): boolean {
  return useSyncExternalStore(subscribePrefs, getPopoutPinned, getPopoutPinned);
}

export function useMiniScale(): number {
  return useSyncExternalStore(subscribePrefs, getMiniScale, getMiniScale);
}

export function useMiniPos(): MiniPlayerPos | null {
  return useSyncExternalStore(subscribePrefs, getMiniPos, getMiniPos);
}

function subscribeLivePlayback(fn: () => void): () => void {
  liveListeners.add(fn);
  return () => {
    liveListeners.delete(fn);
  };
}

export function useLivePlayback(): LiveFeedPlayback | null {
  return useSyncExternalStore(subscribeLivePlayback, () => livePlayback, () => null);
}

export function startMiniDirectFromFeedPage(opts: {
  videoId: number;
  ep: number;
  startTime: number;
  title: string;
  feedVideoIds: number[];
  originTab: string;
  originBucket: NavBucket;
  originStackLen: number;
  originPage: Page;
  rate: number;
  muted: boolean;
  volume: number;
  swipeEp: boolean;
  preferHevc: boolean;
  preferDirect?: boolean;
  preferFlv?: boolean;
  canLines: boolean;
  sourceId: string;
  sourceRev: string;
  canDanmaku: boolean;
  canEpisodes: boolean;
  canComments: boolean;
  canSearch: boolean;
  lineEpoch: number;
}): boolean {
  if (!isNativeExtPlayerSupported() || opts.videoId <= 0) return false;
  recentlyUnmounted = null;
  poppedOriginPage = opts.originPage;
  miniLiveTime = Math.max(0, opts.startTime || 0);

  const deck = opts.feedVideoIds.length > 0 ? opts.feedVideoIds : [opts.videoId];
  const initialEp = Math.max(1, opts.ep || 1);
  const nextSession: MiniPlayerSession = {
    videoId: opts.videoId,
    kind: "video",
    title: opts.title,
    ep: initialEp,
    episodes: [],
    rawPlayUrl: "",
    playUrl: "",
    preferHevc: opts.preferHevc,
    preferDirect: opts.preferDirect,
    preferFlv: opts.preferFlv,
    swipeEp: opts.swipeEp,
    canLines: opts.canLines,
    sourceId: opts.sourceId,
    sourceRev: opts.sourceRev,
    canDanmaku: opts.canDanmaku,
    liked: false,
    collected: false,
    likeCount: 0,
    collectCount: 0,
    canEpisodes: opts.canEpisodes,
    canComments: opts.canComments,
    canSearch: opts.canSearch,
    width: 16,
    height: 9,
    landscapeVideo: true,
    startTime: Math.max(0, opts.startTime || 0),
    paused: false,
    duration: 0,
    rate: opts.rate,
    muted: opts.muted,
    volume: opts.volume,
    enteredMode: "manual",
    originTab: opts.originTab,
    originBucket: opts.originBucket,
    originStackLen: opts.originStackLen,
    originKind: "detail",
    lineEpoch: opts.lineEpoch,
    feedVideoIds: deck,
    // Show window immediately instead of waiting 2.4s for WebView2 boot + network + first video frame.
    deferReveal: false,
    hostHydrating: true,
  };

  miniSession = nextSession;
  notifySession();

  const payload: ExtPlayerSessionPayload = {
    ...nextSession,
    windowTitle: formatExtWindowTitle(nextSession.title || String(nextSession.videoId), nextSession.ep, 1),
    alwaysOnTop: popoutPinned,
  };
  const mySeq = ++extWindowOpSeq;
  extWindowQueue = extWindowQueue
    .catch(() => {})
    .then(() => {
      if (extWindowOpSeq !== mySeq) return;
      return invoke("ext_player_open", { payload });
    })
    .catch(() => {});

  // Kick off api.video + api.play IN PARALLEL from the already-warm main window while
  // WebView2 cold-boots, then hydrate Rust's session so ExtPlayerWindow plays immediately.
  void (async () => {
    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const extract = (info: PlayInfo) => {
      const mainUrl = str(info.streams?.main) || str(info.video_url);
      const hevcUrl = str(info.streams?.hevc) || str(info.video_url_hevc);
      const qualities = Array.isArray(info.qualities) ? info.qualities : [];
      const firstQ = qualities.find((q) => typeof q?.url === "string" && q.url.trim())?.url?.trim() || "";
      const fallback = mainUrl || hevcUrl || firstQ;
      return { mainUrl: mainUrl || firstQ, hevcUrl, qualities, fallback, danmaku: info.danmaku };
    };
    try {
      const [detailRes, playRes] = await Promise.allSettled([
        api.video(opts.videoId),
        api.play(opts.videoId, initialEp, true),
      ]);
      if (extWindowOpSeq !== mySeq || miniSession?.videoId !== opts.videoId) return;
      const detail: Detail | undefined = detailRes.status === "fulfilled" ? detailRes.value : undefined;
      const eps = Array.isArray(detail?.episodes) ? detail.episodes : [];
      const targetEp = eps.length > 0
        ? (eps.some((e) => e.ep_num === initialEp) ? initialEp : eps[0].ep_num)
        : initialEp;
      let streams = playRes.status === "fulfilled" ? extract(playRes.value) : null;
      if (targetEp !== initialEp || !streams?.fallback) {
        try {
          const refreshed = await api.play(opts.videoId, targetEp, true);
          if (extWindowOpSeq !== mySeq || miniSession?.videoId !== opts.videoId) return;
          const nextStreams = extract(refreshed);
          if (nextStreams.fallback) streams = nextStreams;
        } catch {
          // Fallback to direct detail video_url below if available.
        }
      }
      if (!streams?.fallback && detail) {
        const dm = str(detail.video_url);
        const dh = str(detail.video_url_hevc);
        if (dm || dh) {
          streams = { mainUrl: dm || dh, hevcUrl: dh, qualities: [], fallback: dm || dh, danmaku: undefined };
        }
      }
      if (extWindowOpSeq !== mySeq || miniSession?.videoId !== opts.videoId) return;
      const finalTitle = detail?.title?.trim() || opts.title || String(opts.videoId);
      const finalWinTitle = formatExtWindowTitle(finalTitle, targetEp, eps.length);
      if (streams?.fallback) {
        updateMiniSession({
          title: finalTitle,
          ep: targetEp,
          episodes: eps,
          rawPlayUrl: streams.fallback,
          playUrl: streams.fallback,
          mainUrl: streams.mainUrl,
          hevcUrl: streams.hevcUrl || undefined,
          qualities: streams.qualities.length ? streams.qualities : undefined,
          hostHydrating: false,
        });
        await invoke("ext_player_hydrate_media", {
          payload: {
            videoId: opts.videoId,
            ep: targetEp,
            lineEpoch: opts.lineEpoch,
            title: finalTitle,
            windowTitle: finalWinTitle,
            author: detail?.author?.name ?? null,
            desc: detail?.description ?? null,
            score: detail?.score ?? null,
            coverUrl: detail?.cover ?? null,
            episodes: eps,
            rawPlayUrl: streams.fallback,
            playUrl: streams.fallback,
            mainUrl: streams.mainUrl,
            hevcUrl: streams.hevcUrl || null,
            qualities: streams.qualities,
            danmaku: streams.danmaku ?? null,
            liked: Boolean(detail?.interaction?.liked),
            collected: Boolean(detail?.interaction?.collected),
            likeCount: Math.max(0, Number(detail?.counts?.like) || 0),
            collectCount: Math.max(0, Number(detail?.counts?.collect) || 0),
            failedError: null,
          },
        }).catch(() => {});
      } else {
        const errMsg = playRes.status === "rejected" && playRes.reason instanceof Error
          ? playRes.reason.message
          : detailRes.status === "rejected" && detailRes.reason instanceof Error
            ? detailRes.reason.message
            : "";
        await invoke("ext_player_hydrate_media", {
          payload: {
            videoId: opts.videoId,
            ep: targetEp,
            lineEpoch: opts.lineEpoch,
            failedError: errMsg || "unavailable",
          },
        }).catch(() => {});
      }
    } catch {
      // Standalone window fallback timer will fetch directly if hydration failed.
    }
  })();
  return true;
}

export function getDefaultStandalonePlayer(): boolean {
  return defaultStandalonePlayer;
}

export function setDefaultStandalonePlayer(next: boolean): void {
  if (defaultStandalonePlayer === next) return;
  defaultStandalonePlayer = next;
  try {
    window.localStorage.setItem(DEFAULT_STANDALONE_STORAGE_KEY, next ? "1" : "0");
  } catch {
    // Ignore storage errors.
  }
  notifyPrefs();
}

export function useDefaultStandalonePlayer(): boolean {
  return useSyncExternalStore(subscribePrefs, getDefaultStandalonePlayer, getDefaultStandalonePlayer);
}

export function usePendingRestoreSeq(): number {
  return useSyncExternalStore(subscribeRestore, () => pendingRestoreSeq, () => 0);
}
