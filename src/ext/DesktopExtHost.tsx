import { useEffect, useRef } from "react";
import { isMobile } from "../shared/api/api";
import {
  useAccount, useNavigation, useSourceState, type Page,
} from "../shared/model/store";
import { disposeDownloadBridge, ensureDownloadBridgeReady, useDownloadModalState } from "./downloadStore";
import { DownloadModal } from "./DownloadModal";
import { MiniPlayerOverlay } from "./MiniPlayerOverlay";
import {
  canAutoPromoteLiveToMini, closeMiniPlayer, getAutoMiniEnabled, getMiniSession, startMiniFromLive,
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

export function DesktopExtHost() {
  const { tab, stack } = useNavigation();
  const { activeSource, lineEpoch } = useSourceState();
  const { accountScope } = useAccount();
  const infoVisible = useVideoInfoVisible();
  const downloadModal = useDownloadModalState();

  const sourceId = activeSource?.id ?? "";
  const inPlayback = isPlaybackRoute(tab, stack);
  const prevRouteRef = useRef({ tab, stackLen: stack.length, inPlayback });
  const prevScopeRef = useRef({ sourceId, accountScope, lineEpoch });

  useEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return;
    void ensureDownloadBridgeReady();
    return () => {
      disposeDownloadBridge();
    };
  }, []);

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
    if (
      prevScope.sourceId !== sourceId
      || prevScope.accountScope !== accountScope
      || prevScope.lineEpoch !== lineEpoch
    ) {
      prevScopeRef.current = { sourceId, accountScope, lineEpoch };
      if (getMiniSession()) {
        closeMiniPlayer({ handBackToLive: false });
      }
    }
  }, [sourceId, accountScope, lineEpoch]);

  useEffect(() => {
    if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return;
    const prev = prevRouteRef.current;
    prevRouteRef.current = { tab, stackLen: stack.length, inPlayback };

    if (prev.inPlayback && !inPlayback) {
      if (!getMiniSession() && getAutoMiniEnabled() && canAutoPromoteLiveToMini()) {
        startMiniFromLive("auto", prev.tab, prev.stackLen);
      }
      return;
    }

    const activeMini = getMiniSession();
    if (inPlayback && activeMini) {
      if (
        activeMini.enteredMode === "auto"
        && tab === activeMini.originTab
        && stack.length === activeMini.originStackLen
      ) {
        closeMiniPlayer({ handBackToLive: true });
      } else if (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top?.kind === "feed" || top?.kind === "post") {
          closeMiniPlayer({ handBackToLive: false });
        }
      }
    }
  }, [tab, stack, inPlayback]);

  if (isMobile || import.meta.env.VITE_APP_EDITION === "tv") return null;

  return (
    <>
      <MiniPlayerOverlay />
      <DownloadModal />
    </>
  );
}
