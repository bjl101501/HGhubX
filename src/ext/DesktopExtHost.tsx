import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useLayoutEffect, useRef } from "react";
import { isMobile } from "../shared/api/api";
import { normalizePlaybackRate } from "../shared/lib/playbackRates";
import {
  useAccount, useNavigation, usePlaybackAudio, usePreferences, useSourceState, type NavBucket, type Page, type PageInput,
} from "../shared/model/store";
import { STORAGE_KEYS } from "../shared/storage/storage";
import { exitDesktopMiniPip, isDesktopMiniPipActive } from "../shared/model/desktopMiniPip";
import { exitPortraitDock, getPortraitDockSnapshot } from "../shared/model/portraitDock";
import { getDanmakuConfig, updateDanmakuConfig, type DanmakuConfig } from "../features/danmaku/danmakuStore";
import {
  disposeDownloadBridge, ensureDownloadBridgeReady, openDownloadPicker,
  useDownloadModalState, type DownloadPickerContext,
} from "./downloadStore";
import { DownloadModal } from "./DownloadModal";
import { MiniPlayerOverlay } from "./MiniPlayerOverlay";
import { SourceHubModal } from "./SourceHubModal";
import { useSourceHubState } from "./sourceHubStore";
import {
  canAutoPromoteLiveToMini, clearMiniSessionFromExternal, closeMiniPlayerAsync,
  consumeHandbackRedirectBypass, consumePoppedOriginPage, getAutoMiniEnabled,
  getDefaultStandalonePlayer, getHomeFeedDeck, getLivePlayback, getMiniSession,
  isNativeExtPlayerSupported, queuePendingRestore, requestMoreHomeFeed, setPoppedOriginPage,
  startMiniDirectFromFeedPage, startMiniFromLive, subscribeHomeFeedDeck, updateMiniSession,
  type ExtPlayerLiveState,
} from "./miniPlayerStore";
import { toggleVideoInfoVisible, useVideoInfoVisible } from "./videoInfoStore";
import "./desktopExt.css";

function isPlaybackRoute(tab: string, railBucket: string | null, stack: Page[]): boolean {
  if (stack.length > 0) {
    const top = stack[stack.length - 1];
    return top?.kind === "feed" || top?.kind === "post";
  }
  return railBucket === null && tab === "home";
}

function resolveNavBucket(rawBucket: string | undefined, fallbackTab: string | undefined): NavBucket {
  const pick = (v?: string): NavBucket | null =>
    v === "home" || v === "search" || v === "category" || v === "profile" || v === "ranks" || v === "settings"
      ? v
      : null;
  return pick(rawBucket) ?? pick(fallbackTab) ?? "home";
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

type HistoryEventPayload = {
  videoId: number;
  ep: number;
  timeSec: number;
  duration: number;
};

type InteractEventPayload = {
  action: "like" | "collect" | "query";
  kind: "video" | "post";
  videoId: number;
  ep: number;
  on?: boolean;
  knownEpisodes?: number;
};

type PrefEventPayload = {
  swipeEp?: boolean;
  preferHevc?: boolean;
  playbackRate?: number;
};

type VideoChangedEventPayload = {
  videoId: number;
  ep: number;
  title?: string;
  originKind?: "home" | "detail";
  originBucket?: NavBucket;
  feedVideoIds?: number[];
};

export function DesktopExtHost() {
  const { tab, railBucket, activeBucket, stack, setTab, push, pop, popFromBucket, restoreToBucket } = useNavigation();
  const { activeSource, capabilities, lineEpoch } = useSourceState();
  const { accountScope, addHistory, isLiked, isFav, setLiked, setCollected } = useAccount();
  const { muted, volume, setMuted, setVolume } = usePlaybackAudio();
  const {
    swipeEp, preferHevc, playbackRate,
    setSwipeEp, setPreferHevc, setPlaybackRate,
  } = usePreferences();
  const infoVisible = useVideoInfoVisible();
  const downloadModal = useDownloadModalState();
  const sourceHub = useSourceHubState();

  const nativeWindowMode = isNativeExtPlayerSupported();
  const sourceId = activeSource?.id ?? "";
  const sourceRev = `${sourceId}:${activeSource?.version ?? ""}`;
  const inPlayback = isPlaybackRoute(tab, railBucket, stack);
  const stackKeys = stack.map((p) => p.key);
  const topPage = stack.length > 0 ? stack[stack.length - 1] : null;
  const prevRouteRef = useRef({
    tab,
    railBucket,
    activeBucket,
    stackLen: stack.length,
    stackKeys,
    topPage,
    inPlayback,
  });
  const prevScopeRef = useRef({ sourceId, accountScope, lineEpoch });
  const selfLineSwitchUntilRef = useRef(0);
  const handbackNavigatingRef = useRef(false);
  const redirectPoppingRef = useRef(false);

  const hostRef = useRef({
    tab, railBucket, activeBucket, stack, setTab, push, pop, popFromBucket, restoreToBucket,
    addHistory, isLiked, isFav, setLiked, setCollected,
    muted, volume, swipeEp, preferHevc, playbackRate, capabilities, sourceId, sourceRev, lineEpoch,
    setMuted, setVolume, setSwipeEp, setPreferHevc, setPlaybackRate,
  });
  hostRef.current = {
    tab, railBucket, activeBucket, stack, setTab, push, pop, popFromBucket, restoreToBucket,
    addHistory, isLiked, isFav, setLiked, setCollected,
    muted, volume, swipeEp, preferHevc, playbackRate, capabilities, sourceId, sourceRev, lineEpoch,
    setMuted, setVolume, setSwipeEp, setPreferHevc, setPlaybackRate,
  };

  useEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return;
    void ensureDownloadBridgeReady();
    return () => {
      disposeDownloadBridge();
    };
  }, []);

  useEffect(() => {
    if (!nativeWindowMode) return undefined;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const bind = <T,>(event: string, handler: (payload: T) => void) => {
      void listen<T>(event, (ev) => {
        if (!disposed && ev.payload !== undefined) handler(ev.payload);
      })
        .then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        })
        .catch(() => {});
    };

    bind<ExtPlayerLiveState>("hg:ext-player-handback", (state) => {
      const {
        restoreToBucket: restoreBucket,
        addHistory: saveHist, setMuted: syncMuted, setVolume: syncVolume,
        setPlaybackRate: syncPlaybackRate,
      } = hostRef.current;
      if (state.kind === "video" && state.videoId > 0 && state.duration > 0) {
        saveHist(state.videoId, state.ep, state.timeSec, state.duration);
      }
      // Call syncVolume BEFORE syncMuted because store.setVolume(v > 0) clears muted to false.
      if (Number.isFinite(state.volume) && state.volume >= 0 && state.volume <= 1) {
        syncVolume(state.volume);
      }
      syncMuted(Boolean(state.muted));
      const syncedRate = typeof state.rate === "number" && Number.isFinite(state.rate) && state.rate > 0
        ? normalizePlaybackRate(state.rate)
        : undefined;
      if (syncedRate !== undefined) {
        syncPlaybackRate(syncedRate);
      }
      const prevMini = getMiniSession();
      const originPage = consumePoppedOriginPage();
      const homeLive = getLivePlayback();
      const targetBucket = resolveNavBucket(
        state.originBucket ?? prevMini?.originBucket,
        state.originTab || prevMini?.originTab,
      );
      clearMiniSessionFromExternal();
      queuePendingRestore({
        videoId: state.videoId,
        ep: state.ep,
        timeSec: state.timeSec,
        autoplay: !state.paused,
        ...(syncedRate !== undefined ? { rate: syncedRate } : undefined),
      });

      handbackNavigatingRef.current = true;
      queueMicrotask(() => {
        handbackNavigatingRef.current = false;
      });

      if (state.kind === "post") {
        restoreBucket(targetBucket, { kind: "post", id: state.videoId });
        return;
      }
      if (state.originKind === "home") {
        const homeDeck = getHomeFeedDeck();
        const sameHomeItem =
          (homeLive?.originKind === "home" && homeLive.videoId === state.videoId)
          || (prevMini?.originKind === "home" && prevMini.videoId === state.videoId);
        if (sameHomeItem) {
          restoreBucket("home", null);
          return;
        }
        const foundIdx = homeDeck.indexOf(state.videoId);
        restoreBucket("home", {
          kind: "feed",
          videoIds: foundIdx >= 0 ? homeDeck : [state.videoId],
          index: foundIdx >= 0 ? foundIdx : 0,
          title: state.title,
          startEp: state.ep,
          startTime: state.timeSec,
        });
        return;
      }
      const deck = originPage?.kind === "feed" && originPage.videoIds.length > 0
        ? originPage.videoIds
        : prevMini?.feedVideoIds && prevMini.feedVideoIds.length > 0
          ? prevMini.feedVideoIds
          : [state.videoId];
      const foundIdx = deck.indexOf(state.videoId);
      const feedPage: PageInput = {
        kind: "feed",
        videoIds: foundIdx >= 0 ? deck : [state.videoId],
        index: foundIdx >= 0 ? foundIdx : 0,
        title: (originPage?.kind === "feed" ? originPage.title : "") || state.title,
        startEp: state.ep,
        startTime: state.timeSec,
      };
      restoreBucket(targetBucket, feedPage);
    });

    bind<ExtPlayerLiveState>("hg:ext-player-closed", (state) => {
      const prevMini = getMiniSession();
      if (state.kind === "video" && state.videoId > 0 && state.duration > 0) {
        hostRef.current.addHistory(state.videoId, state.ep, state.timeSec, state.duration);
      }
      if (Number.isFinite(state.volume) && state.volume >= 0 && state.volume <= 1) {
        hostRef.current.setVolume(state.volume);
      }
      hostRef.current.setMuted(Boolean(state.muted));
      const syncedRate = typeof state.rate === "number" && Number.isFinite(state.rate) && state.rate > 0
        ? normalizePlaybackRate(state.rate)
        : undefined;
      if (syncedRate !== undefined) {
        hostRef.current.setPlaybackRate(syncedRate);
      }
      // If Home was suspended while standalone played, keep Home paused at the latest closed timestamp
      // so closing standalone never unexpectedly resumes stale audio on Home.
      if ((state.originKind === "home" || prevMini?.originKind === "home") && state.videoId > 0) {
        queuePendingRestore({
          videoId: state.videoId,
          ep: state.ep,
          timeSec: state.timeSec,
          autoplay: false,
          ...(syncedRate !== undefined ? { rate: syncedRate } : undefined),
        });
      }
      clearMiniSessionFromExternal();
    });

    bind<HistoryEventPayload>("hg:ext-player-history", (p) => {
      if (p.videoId > 0 && p.duration > 0) {
        hostRef.current.addHistory(p.videoId, p.ep, p.timeSec, p.duration);
      }
    });

    bind<DownloadPickerContext>("hg:ext-player-open-download", (ctx) => {
      openDownloadPicker(ctx);
    });

    bind<InteractEventPayload>("hg:ext-player-interact", (req) => {
      if (!req || req.videoId <= 0) return;
      const emitState = (opts?: { error?: string; isQuery?: boolean }) => {
        const latest = hostRef.current;
        void emit("hg:ext-player-interact-state", {
          videoId: req.videoId,
          ep: req.ep,
          liked: latest.isLiked(req.videoId, req.ep, req.kind),
          collected: latest.isFav(req.videoId, req.kind),
          ...(opts?.isQuery ? { isQuery: true } : undefined),
          ...(opts?.error ? { error: opts.error } : undefined),
        }).catch(() => {});
      };
      if (req.action === "query") {
        emitState({ isQuery: true });
        return;
      }
      if (req.action === "like") {
        const next = Boolean(req.on);
        void hostRef.current.setLiked(req.kind, req.videoId, req.ep, next)
          .then(() => {
            void emit("hg:ext-player-interact-state", {
              videoId: req.videoId,
              ep: req.ep,
              liked: next,
              collected: hostRef.current.isFav(req.videoId, req.kind),
            }).catch(() => {});
          })
          .catch((err) => {
            emitState({ error: err instanceof Error ? err.message : String(err || "") });
          });
      } else if (req.action === "collect") {
        const next = Boolean(req.on);
        void hostRef.current.setCollected(req.kind, req.videoId, next, req.knownEpisodes)
          .then(() => {
            void emit("hg:ext-player-interact-state", {
              videoId: req.videoId,
              ep: req.ep,
              liked: hostRef.current.isLiked(req.videoId, req.ep, req.kind),
              collected: next,
            }).catch(() => {});
          })
          .catch((err) => {
            emitState({ error: err instanceof Error ? err.message : String(err || "") });
          });
      }
    });

    bind<PrefEventPayload>("hg:ext-player-pref", (pref) => {
      if (typeof pref.swipeEp === "boolean") {
        hostRef.current.setSwipeEp(pref.swipeEp);
        updateMiniSession({ swipeEp: pref.swipeEp });
      }
      if (typeof pref.preferHevc === "boolean") {
        hostRef.current.setPreferHevc(pref.preferHevc);
        updateMiniSession({ preferHevc: pref.preferHevc });
      }
      if (typeof pref.playbackRate === "number" && Number.isFinite(pref.playbackRate) && pref.playbackRate > 0) {
        const normalized = normalizePlaybackRate(pref.playbackRate);
        hostRef.current.setPlaybackRate(normalized);
        updateMiniSession({ rate: normalized });
      }
    });

    bind<Record<string, unknown>>("hg:ext-player-need-more", () => {
      requestMoreHomeFeed();
    });

    bind<VideoChangedEventPayload>("hg:ext-player-video-changed", (ev) => {
      if (!ev || ev.videoId <= 0) return;
      updateMiniSession({
        videoId: ev.videoId,
        ep: ev.ep > 0 ? ev.ep : 1,
        ...(typeof ev.title === "string" && ev.title.trim() ? { title: ev.title } : undefined),
        ...(ev.originKind ? { originKind: ev.originKind } : undefined),
        ...(ev.originBucket ? { originBucket: ev.originBucket } : undefined),
        ...(Array.isArray(ev.feedVideoIds) && ev.feedVideoIds.length > 0 ? { feedVideoIds: ev.feedVideoIds } : undefined),
      });
    });

    bind<{ url?: string }>("hg:ext-player-line-switched", () => {
      selfLineSwitchUntilRef.current = Date.now() + 2500;
      window.dispatchEvent(new Event("hg:line-changed"));
    });

    const unsubDeck = subscribeHomeFeedDeck((ids) => {
      if (disposed || ids.length === 0) return;
      const cur = getMiniSession();
      if (!cur || cur.originKind !== "home") return;
      updateMiniSession({ feedVideoIds: ids });
      void emit("hg:ext-player-deck", { originKind: "home", videoIds: ids }).catch(() => {});
    });

    return () => {
      disposed = true;
      unsubDeck();
      for (const fn of unlisteners) fn();
    };
  }, [nativeWindowMode]);

  useEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return;
    document.documentElement.dataset.extVideoInfo = infoVisible ? "visible" : "hidden";
    return () => {
      delete document.documentElement.dataset.extVideoInfo;
    };
  }, [infoVisible]);

  useEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return;
    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== STORAGE_KEYS.danmakuConfig || !ev.newValue) return;
      try {
        const currentRaw = JSON.stringify(getDanmakuConfig());
        if (currentRaw === ev.newValue) return;
        const parsed = JSON.parse(ev.newValue) as Partial<DanmakuConfig>;
        if (parsed && typeof parsed === "object") {
          updateDanmakuConfig(parsed);
        }
      } catch {
        /* ignore malformed cross-window payload */
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (downloadModal.open || sourceHub.open || isEditableElement(e.target)) return;
      if (document.querySelector(".ios-modal-backdrop, [role='dialog'][aria-modal='true']")) return;
      const lower = e.key.toLowerCase();
      if (lower === "i") {
        e.preventDefault();
        toggleVideoInfoVisible();
        return;
      }
      if (lower === "p" && !e.repeat) {
        const activeMini = getMiniSession();
        const curLive = getLivePlayback();
        const curStack = hostRef.current.stack;
        const curInPlayback = isPlaybackRoute(prevRouteRef.current.tab, prevRouteRef.current.railBucket, curStack);
        if (!activeMini && !curLive && !curInPlayback) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (activeMini) {
          const originPage = consumePoppedOriginPage();
          const targetBucket = resolveNavBucket(activeMini.originBucket, activeMini.originTab);
          void closeMiniPlayerAsync({
            handBackToLive: true,
            onSaveHistory: (s: ExtPlayerLiveState) => {
              if (s.kind === "video" && s.videoId > 0 && s.duration > 0) {
                hostRef.current.addHistory(s.videoId, s.ep, s.timeSec, s.duration);
              }
              if (Number.isFinite(s.volume) && s.volume >= 0 && s.volume <= 1) {
                hostRef.current.setVolume(s.volume);
              }
              hostRef.current.setMuted(Boolean(s.muted));
              if (typeof s.rate === "number" && Number.isFinite(s.rate) && s.rate > 0) {
                hostRef.current.setPlaybackRate(normalizePlaybackRate(s.rate));
              }
            },
          }).then((res) => {
            if (!res) return;
            handbackNavigatingRef.current = true;
            queueMicrotask(() => {
              handbackNavigatingRef.current = false;
            });
            if (activeMini.originKind === "home") {
              const liveNow = getLivePlayback();
              if (liveNow?.originKind === "home" && liveNow.videoId === res.videoId) {
                hostRef.current.restoreToBucket("home", null);
                return;
              }
              const deck = getHomeFeedDeck();
              const foundIdx = deck.indexOf(res.videoId);
              hostRef.current.restoreToBucket("home", {
                kind: "feed",
                videoIds: foundIdx >= 0 ? deck : [res.videoId],
                index: foundIdx >= 0 ? foundIdx : 0,
                title: activeMini.title || "",
                startEp: res.ep,
                startTime: res.timeSec,
              });
              return;
            }
            const deck = originPage?.kind === "feed" && originPage.videoIds.length > 0
              ? originPage.videoIds
              : activeMini.feedVideoIds && activeMini.feedVideoIds.length > 0
                ? activeMini.feedVideoIds
                : [res.videoId];
            const foundIdx = deck.indexOf(res.videoId);
            hostRef.current.restoreToBucket(targetBucket, {
              kind: "feed",
              videoIds: foundIdx >= 0 ? deck : [res.videoId],
              index: foundIdx >= 0 ? foundIdx : 0,
              title: (originPage?.kind === "feed" ? originPage.title : "") || activeMini.title || "",
              startEp: res.ep,
              startTime: res.timeSec,
            });
          });
          return;
        }
        if (curLive) {
          if (isDesktopMiniPipActive()) {
            void exitDesktopMiniPip({ restoreMaximized: false, restoreBounds: false });
          }
          if (getPortraitDockSnapshot().active) {
            void exitPortraitDock();
          }
          const curBucket = hostRef.current.activeBucket;
          if (curStack.length > 0) {
            const currentPage = curStack[curStack.length - 1] ?? null;
            const started = startMiniFromLive("manual", prevRouteRef.current.tab, curStack.length, currentPage, curBucket);
            if (started) hostRef.current.pop();
          } else {
            startMiniFromLive("manual", prevRouteRef.current.tab, 0, null, curBucket);
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [downloadModal.open, sourceHub.open]);

  useEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return;
    const prevScope = prevScopeRef.current;
    const sourceOrAccountChanged = prevScope.sourceId !== sourceId || prevScope.accountScope !== accountScope;
    const lineChanged = prevScope.lineEpoch !== lineEpoch;
    if (sourceOrAccountChanged || lineChanged) {
      prevScopeRef.current = { sourceId, accountScope, lineEpoch };
      if (!sourceOrAccountChanged && lineChanged && Date.now() < selfLineSwitchUntilRef.current) {
        return;
      }
      if (getMiniSession()) {
        void closeMiniPlayerAsync({
          handBackToLive: false,
          onSaveHistory: (s) => {
            if (s.kind === "video" && s.videoId > 0 && s.duration > 0) {
              hostRef.current.addHistory(s.videoId, s.ep, s.timeSec, s.duration);
            }
          },
        });
      }
    }
  }, [sourceId, accountScope, lineEpoch]);

  useLayoutEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return;
    const prev = prevRouteRef.current;
    const nextStackKeys = stack.map((p) => p.key);
    const curTopPage = stack.length > 0 ? stack[stack.length - 1] : null;
    prevRouteRef.current = {
      tab,
      railBucket,
      activeBucket,
      stackLen: stack.length,
      stackKeys: nextStackKeys,
      topPage: curTopPage,
      inPlayback,
    };

    if (redirectPoppingRef.current) {
      redirectPoppingRef.current = false;
      return;
    }

    if (prev.inPlayback && !inPlayback) {
      // Pressing Back / popping a stacked playback page exits playback explicitly:
      // do not auto-open the standalone player window.
      const isBackExit = prev.stackKeys.length > 0
        && activeBucket === prev.activeBucket
        && nextStackKeys.length < prev.stackKeys.length
        && nextStackKeys.every((key, idx) => key === prev.stackKeys[idx]);
      if (isBackExit) return;

      if (!getMiniSession() && getAutoMiniEnabled() && canAutoPromoteLiveToMini()) {
        const started = startMiniFromLive(
          "auto",
          prev.tab,
          prev.stackLen,
          prev.topPage,
          prev.activeBucket,
        );
        // Unmount the background stacked Feed from the previous bucket so switching back never
        // resurrects a stale player at the old timestamp alongside the standalone window.
        if (started && prev.topPage && (prev.topPage.kind === "feed" || prev.topPage.kind === "post")) {
          popFromBucket(prev.activeBucket, prev.topPage.key);
        }
      }
      return;
    }

    const activeMini = getMiniSession();
    const isFreshPushInBucket = activeBucket === prev.activeBucket
      && stack.length > prev.stackLen
      && !handbackNavigatingRef.current;

    // Returning to the originating bucket after an auto-popout hands playback back seamlessly.
    if (
      activeMini
      && activeMini.enteredMode === "auto"
      && activeBucket !== prev.activeBucket
      && activeBucket === resolveNavBucket(activeMini.originBucket, activeMini.originTab)
    ) {
      const expectedStackLenAfterPop = activeMini.originKind === "home"
        ? 0
        : Math.max(0, activeMini.originStackLen - 1);
      if (stack.length === expectedStackLenAfterPop) {
        const originPage = consumePoppedOriginPage();
        const saveLive = (s: ExtPlayerLiveState) => {
          if (s.kind === "video" && s.videoId > 0 && s.duration > 0) {
            hostRef.current.addHistory(s.videoId, s.ep, s.timeSec, s.duration);
          }
          if (Number.isFinite(s.volume) && s.volume >= 0 && s.volume <= 1) {
            hostRef.current.setVolume(s.volume);
          }
          hostRef.current.setMuted(Boolean(s.muted));
          if (typeof s.rate === "number" && Number.isFinite(s.rate) && s.rate > 0) {
            hostRef.current.setPlaybackRate(normalizePlaybackRate(s.rate));
          }
        };
        const homeLive = getLivePlayback();
        void closeMiniPlayerAsync({ handBackToLive: true, onSaveHistory: saveLive }).then((res) => {
          if (!res) return;
          handbackNavigatingRef.current = true;
          queueMicrotask(() => {
            handbackNavigatingRef.current = false;
          });
          if (activeMini.originKind === "home") {
            if (homeLive?.originKind === "home" && res.videoId !== homeLive.videoId) {
              const deck = getHomeFeedDeck();
              const foundIdx = deck.indexOf(res.videoId);
              hostRef.current.restoreToBucket("home", {
                kind: "feed",
                videoIds: foundIdx >= 0 ? deck : [res.videoId],
                index: foundIdx >= 0 ? foundIdx : 0,
                title: activeMini.title || "",
                startEp: res.ep,
                startTime: res.timeSec,
              });
            }
            return;
          }
          const deck = originPage?.kind === "feed" && originPage.videoIds.length > 0
            ? originPage.videoIds
            : activeMini.feedVideoIds && activeMini.feedVideoIds.length > 0
              ? activeMini.feedVideoIds
              : [res.videoId];
          const foundIdx = deck.indexOf(res.videoId);
          hostRef.current.restoreToBucket(activeBucket, {
            kind: "feed",
            videoIds: foundIdx >= 0 ? deck : [res.videoId],
            index: foundIdx >= 0 ? foundIdx : 0,
            title: (originPage?.kind === "feed" ? originPage.title : "") || activeMini.title || "",
            startEp: res.ep,
            startTime: res.timeSec,
          });
        });
        return;
      }
    }

    if (inPlayback && activeMini) {
      const saveLive = (s: ExtPlayerLiveState) => {
        if (s.kind === "video" && s.videoId > 0 && s.duration > 0) {
          hostRef.current.addHistory(s.videoId, s.ep, s.timeSec, s.duration);
        }
        // Call setVolume BEFORE setMuted because store.setVolume(v > 0) clears muted to false.
        if (Number.isFinite(s.volume) && s.volume >= 0 && s.volume <= 1) {
          hostRef.current.setVolume(s.volume);
        }
        hostRef.current.setMuted(Boolean(s.muted));
      };

      if (isFreshPushInBucket) {
        const top = stack[stack.length - 1];
        if (top?.kind === "feed" && (top.feedKind ?? "video") === "video" && top.videoIds.length > 0) {
          if (nativeWindowMode) {
            const idx = Math.max(0, Math.min(top.videoIds.length - 1, top.index ?? 0));
            const targetVideoId = top.videoIds[idx] ?? 0;
            if (targetVideoId > 0) {
              redirectPoppingRef.current = true;
              setPoppedOriginPage(top);
              updateMiniSession({
                videoId: targetVideoId,
                ep: top.startEp ?? 1,
                title: top.title || activeMini.title,
                originKind: "detail",
                enteredMode: "manual",
                originTab: tab,
                originBucket: activeBucket,
                originStackLen: stack.length,
                feedVideoIds: top.videoIds,
              });
              pop();
              void emit("hg:ext-player-load-video", {
                videoId: targetVideoId,
                ep: top.startEp ?? 1,
                startTime: top.startTime ?? 0,
                title: top.title || "",
                feedVideoIds: top.videoIds,
                originKind: "detail",
                originBucket: activeBucket,
              }).catch(() => {});
              return;
            }
          } else {
            void closeMiniPlayerAsync({ handBackToLive: false, onSaveHistory: saveLive });
          }
        }
      }
      return;
    }

    // Default standalone player for non-Home videos (every video pushed onto the stack outside the Home carousel).
    if (inPlayback && !activeMini && nativeWindowMode && isFreshPushInBucket && getDefaultStandalonePlayer()) {
      const top = stack[stack.length - 1];
      if (top?.kind === "feed" && (top.feedKind ?? "video") === "video" && top.videoIds.length > 0) {
        const idx = Math.max(0, Math.min(top.videoIds.length - 1, top.index ?? 0));
        const targetVideoId = top.videoIds[idx] ?? 0;
        if (targetVideoId > 0 && !consumeHandbackRedirectBypass(targetVideoId)) {
          const h = hostRef.current;
          const caps = h.capabilities;
          const started = startMiniDirectFromFeedPage({
            videoId: targetVideoId,
            ep: top.startEp ?? 1,
            startTime: top.startTime ?? 0,
            title: top.title || "",
            feedVideoIds: top.videoIds,
            originTab: tab,
            originBucket: activeBucket,
            originStackLen: stack.length,
            originPage: top,
            rate: h.playbackRate,
            muted: h.muted,
            volume: h.volume,
            swipeEp: h.swipeEp,
            preferHevc: h.preferHevc,
            preferDirect: Boolean(caps.playback.mp4 && !caps.playback.hls),
            preferFlv: Boolean(caps.playback.flv && !caps.playback.hls && !caps.playback.mp4),
            canLines: Boolean(caps.lines),
            sourceId: h.sourceId,
            sourceRev: h.sourceRev,
            canDanmaku: Boolean(caps.playback.danmaku),
            canEpisodes: Boolean(caps.detail.episodes),
            canComments: Boolean(caps.detail.comments),
            canSearch: Boolean(caps.search),
            lineEpoch: h.lineEpoch,
          });
          if (started) {
            redirectPoppingRef.current = true;
            pop();
          }
        }
      }
    }
  }, [tab, railBucket, activeBucket, stack, inPlayback, nativeWindowMode, pop, popFromBucket]);

  // Keep the main window floating volume card open across slight pointer slips and slider dragging.
  useEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return undefined;
    let closeTimer: number | null = null;
    let dragging = false;
    let activeRoot: HTMLElement | null = null;

    const clearTimer = () => {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
    };

    const setOpen = (root: HTMLElement | null, open: boolean) => {
      if (activeRoot && activeRoot !== root) {
        delete activeRoot.dataset.extVolOpen;
      }
      if (open && root) {
        activeRoot = root;
        root.dataset.extVolOpen = "true";
      } else {
        if (activeRoot) {
          delete activeRoot.dataset.extVolOpen;
          activeRoot = null;
        }
        if (root) {
          delete root.dataset.extVolOpen;
        }
      }
    };

    const scheduleClose = () => {
      clearTimer();
      closeTimer = window.setTimeout(() => {
        closeTimer = null;
        if (!dragging) setOpen(null, false);
      }, 260);
    };

    const onPointerOver = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      const vol = target?.closest?.(".player-root:not(.ext-popout-surface) .desktop-controls .player-volume");
      if (!vol) return;
      const root = vol.closest(".player-root") as HTMLElement | null;
      if (!root) return;
      clearTimer();
      setOpen(root, true);
    };

    const onPointerOut = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      const vol = target?.closest?.(".player-root:not(.ext-popout-surface) .desktop-controls .player-volume");
      if (!vol) return;
      const related = ev.relatedTarget as Element | null;
      if (related?.closest?.(".player-volume") === vol) return;
      if (!dragging) scheduleClose();
    };

    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      const slider = target?.closest?.(".player-root:not(.ext-popout-surface) .desktop-controls .player-volume-slider");
      if (slider) {
        const root = slider.closest(".player-root") as HTMLElement | null;
        clearTimer();
        dragging = true;
        if (root) setOpen(root, true);
      } else if (!target?.closest?.(".player-root:not(.ext-popout-surface) .desktop-controls .player-volume")) {
        clearTimer();
        dragging = false;
        setOpen(null, false);
      }
    };

    const onPointerUp = () => {
      if (!dragging) return;
      dragging = false;
      const hovering = Boolean(activeRoot?.querySelector(".player-volume:hover"));
      if (!hovering) scheduleClose();
    };

    document.addEventListener("pointerover", onPointerOver);
    document.addEventListener("pointerout", onPointerOut);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      clearTimer();
      dragging = false;
      setOpen(null, false);
      document.removeEventListener("pointerover", onPointerOver);
      document.removeEventListener("pointerout", onPointerOut);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, []);

  if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return null;

  return (
    <>
      {!nativeWindowMode && <MiniPlayerOverlay />}
      <DownloadModal />
      <SourceHubModal />
    </>
  );
}
