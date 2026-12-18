import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";
import { isMobile } from "../shared/api/api";
import {
  useAccount, useNavigation, usePlaybackAudio, usePreferences, useSourceState, type Page,
} from "../shared/model/store";
import {
  disposeDownloadBridge, ensureDownloadBridgeReady, openDownloadPicker,
  useDownloadModalState, type DownloadPickerContext,
} from "./downloadStore";
import { DownloadModal } from "./DownloadModal";
import { MiniPlayerOverlay } from "./MiniPlayerOverlay";
import {
  canAutoPromoteLiveToMini, clearMiniSessionFromExternal, closeMiniPlayerAsync,
  consumePoppedOriginPage, getAutoMiniEnabled, getMiniSession, isNativeExtPlayerSupported,
  queuePendingRestore, startMiniFromLive, type ExtPlayerLiveState,
} from "./miniPlayerStore";
import { toggleVideoInfoVisible, useVideoInfoVisible } from "./videoInfoStore";
import "./desktopExt.css";

function isPlaybackRoute(tab: string, stack: Page[]): boolean {
  if (stack.length > 0) {
    const top = stack[stack.length - 1];
    return top?.kind === "feed" || top?.kind === "post";
  }
  return tab === "home";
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
};

export function DesktopExtHost() {
  const { tab, stack, setTab, push, pop } = useNavigation();
  const { activeSource, lineEpoch } = useSourceState();
  const { accountScope, addHistory, isLiked, isFav, setLiked, setCollected } = useAccount();
  const { setMuted, setVolume } = usePlaybackAudio();
  const { setSwipeEp, setPreferHevc } = usePreferences();
  const infoVisible = useVideoInfoVisible();
  const downloadModal = useDownloadModalState();

  const nativeWindowMode = isNativeExtPlayerSupported();
  const sourceId = activeSource?.id ?? "";
  const inPlayback = isPlaybackRoute(tab, stack);
  const stackKeys = stack.map((p) => p.key);
  const prevRouteRef = useRef({ tab, stackLen: stack.length, stackKeys, inPlayback });
  const prevScopeRef = useRef({ sourceId, accountScope, lineEpoch });
  const selfLineSwitchUntilRef = useRef(0);

  const hostRef = useRef({
    stack, setTab, push, pop, addHistory, isLiked, isFav, setLiked, setCollected,
    setMuted, setVolume, setSwipeEp, setPreferHevc,
  });
  hostRef.current = {
    stack, setTab, push, pop, addHistory, isLiked, isFav, setLiked, setCollected,
    setMuted, setVolume, setSwipeEp, setPreferHevc,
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
        stack: curStack, setTab: goTab, push: pushPage, pop: popPage,
        addHistory: saveHist, setMuted: syncMuted, setVolume: syncVolume,
      } = hostRef.current;
      if (state.kind === "video" && state.videoId > 0 && state.duration > 0) {
        saveHist(state.videoId, state.ep, state.timeSec, state.duration);
      }
      // Call syncVolume BEFORE syncMuted because store.setVolume(v > 0) clears muted to false.
      if (Number.isFinite(state.volume) && state.volume >= 0 && state.volume <= 1) {
        syncVolume(state.volume);
      }
      syncMuted(Boolean(state.muted));
      const originPage = consumePoppedOriginPage();
      clearMiniSessionFromExternal();
      queuePendingRestore({
        videoId: state.videoId,
        ep: state.ep,
        timeSec: state.timeSec,
        autoplay: !state.paused,
      });

      if (state.kind === "post") {
        pushPage({ kind: "post", id: state.videoId });
        return;
      }
      if (state.originKind === "home") {
        goTab("home");
        return;
      }
      const targetIdx = Math.max(0, state.originStackLen - 1);
      if (
        state.originStackLen > 0
        && curStack.length >= state.originStackLen
        && curStack[targetIdx]?.kind === "feed"
      ) {
        const toPop = curStack.length - state.originStackLen;
        for (let i = 0; i < toPop; i += 1) {
          popPage();
        }
        return;
      }
      if (originPage?.kind === "feed" && originPage.videoIds.length > 0) {
        const foundIdx = originPage.videoIds.indexOf(state.videoId);
        pushPage({
          kind: "feed",
          videoIds: foundIdx >= 0 ? originPage.videoIds : [state.videoId],
          index: foundIdx >= 0 ? foundIdx : 0,
          title: originPage.title || state.title,
          startEp: state.ep,
          startTime: state.timeSec,
        });
        return;
      }
      pushPage({
        kind: "feed",
        videoIds: [state.videoId],
        index: 0,
        title: state.title,
        startEp: state.ep,
        startTime: state.timeSec,
      });
    });

    bind<ExtPlayerLiveState>("hg:ext-player-closed", (state) => {
      if (state.kind === "video" && state.videoId > 0 && state.duration > 0) {
        hostRef.current.addHistory(state.videoId, state.ep, state.timeSec, state.duration);
      }
      if (Number.isFinite(state.volume) && state.volume >= 0 && state.volume <= 1) {
        hostRef.current.setVolume(state.volume);
      }
      hostRef.current.setMuted(Boolean(state.muted));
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
      }
      if (typeof pref.preferHevc === "boolean") {
        hostRef.current.setPreferHevc(pref.preferHevc);
      }
    });

    bind<{ url?: string }>("hg:ext-player-line-switched", () => {
      selfLineSwitchUntilRef.current = Date.now() + 2500;
      window.dispatchEvent(new Event("hg:line-changed"));
    });

    return () => {
      disposed = true;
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
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (e.key !== "i" && e.key !== "I") return;
      if (downloadModal.open || isEditableElement(e.target)) return;
      if (document.querySelector(".ios-modal-backdrop, [role='dialog'][aria-modal='true']")) return;
      e.preventDefault();
      toggleVideoInfoVisible();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [downloadModal.open]);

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

  useEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return;
    const prev = prevRouteRef.current;
    const nextStackKeys = stack.map((p) => p.key);
    prevRouteRef.current = { tab, stackLen: stack.length, stackKeys: nextStackKeys, inPlayback };

    if (prev.inPlayback && !inPlayback) {
      // Pressing Back / popping a stacked playback page exits playback explicitly:
      // do not auto-open the standalone player window.
      const isBackExit = prev.stackKeys.length > 0
        && tab === prev.tab
        && nextStackKeys.length < prev.stackKeys.length
        && nextStackKeys.every((key, idx) => key === prev.stackKeys[idx]);
      if (isBackExit) return;

      if (!getMiniSession() && getAutoMiniEnabled() && canAutoPromoteLiveToMini()) {
        startMiniFromLive("auto", prev.tab, prev.stackLen);
      }
      return;
    }

    const activeMini = getMiniSession();
    if (inPlayback && activeMini) {
      const saveLive = (s: ExtPlayerLiveState) => {
        if (s.kind === "video" && s.videoId > 0 && s.duration > 0) {
          hostRef.current.addHistory(s.videoId, s.ep, s.timeSec, s.duration);
        }
      };
      if (
        activeMini.enteredMode === "auto"
        && tab === activeMini.originTab
        && stack.length === activeMini.originStackLen
      ) {
        void closeMiniPlayerAsync({ handBackToLive: true, onSaveHistory: saveLive });
      } else if (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top?.kind === "feed" || top?.kind === "post") {
          void closeMiniPlayerAsync({ handBackToLive: false, onSaveHistory: saveLive });
        }
      }
    }
  }, [tab, stack, inPlayback]);

  if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return null;

  return (
    <>
      {!nativeWindowMode && <MiniPlayerOverlay />}
      <DownloadModal />
    </>
  );
}
