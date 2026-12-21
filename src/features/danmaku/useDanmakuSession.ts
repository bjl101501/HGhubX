import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../shared/api/api";
import type {
  DanmakuEpisodeOption,
  DanmakuFetchResult,
  DanmakuItem,
  DanmakuServer,
  Episode,
  PlayDanmakuSource,
} from "../../shared/api/types";
import { getLocale } from "../../shared/i18n";
import type { DanmakuCanvasProps } from "./DanmakuCanvas";
import { filterDanmakuItems } from "./danmakuFilter";
import {
  clearDanmakuBinding,
  getDanmakuBinding,
  getDanmakuOffset,
  getDanmakuServerById,
  getEnabledDanmakuServers,
  saveDanmakuBinding,
  setDanmakuOffset,
  setSourceDanmakuAutoLoad,
  shouldAutoLoadDanmaku,
  updateDanmakuConfig,
  useDanmakuConfig,
  type DanmakuConfig,
} from "./danmakuStore";

export type DanmakuStatus = "idle" | "waiting" | "loading" | "ready" | "empty" | "error";

export type DanmakuController = {
  config: DanmakuConfig;
  enabled: boolean;
  visible: boolean;
  setVisible: (on: boolean) => void;
  status: DanmakuStatus;
  error: string;
  rawCount: number;
  filteredCount: number;
  matchedServerId: string;
  matchedAnimeId: string;
  matchedTitle: string;
  matchedEpisode: string;
  episodes: DanmakuEpisodeOption[];
  sourceKind: "none" | "native" | "server";
  videoTitle: string;
  episodeNum: number;
  offsetSec: number;
  setOffsetSec: (sec: number) => void;
  autoLoadThisSource: boolean;
  toggleAutoLoadThisSource: (on: boolean) => void;
  hasConfiguredServers: boolean;
  reload: (force?: boolean) => void;
  bindEpisode: (server: DanmakuServer, animeId: string, animeTitle: string, episodes: DanmakuEpisodeOption[], episode: DanmakuEpisodeOption) => void;
  clearBinding: () => void;
  canvasProps: DanmakuCanvasProps;
};

type CachedEntry = {
  items: DanmakuItem[];
  totalRaw: number;
  serverId: string;
  animeId: string;
  title: string;
  episodeTitle: string;
  episodes: DanmakuEpisodeOption[];
  sourceKind: "native" | "server";
};

const MAX_CACHE = 12;
const STABLE_DELAY_MS = 400;
const commentCache = new Map<string, CachedEntry>();

function putCache(key: string, entry: CachedEntry): void {
  if (commentCache.has(key)) commentCache.delete(key);
  commentCache.set(key, entry);
  if (commentCache.size > MAX_CACHE) {
    const oldest = commentCache.keys().next().value;
    if (oldest !== undefined) commentCache.delete(oldest);
  }
}

function resolveChConvert(): number {
  const loc = getLocale().toLowerCase();
  if (loc === "zh-cn") return 1;
  if (loc === "zh-tw" || loc === "zh-hk") return 2;
  return 0;
}

function extractInlineNativeItems(raw: PlayDanmakuSource | undefined): DanmakuItem[] | null {
  if (!raw) return null;
  if (Array.isArray(raw)) return raw.length ? raw : null;
  if (typeof raw === "object" && Array.isArray(raw.items) && raw.items.length) return raw.items;
  return null;
}

function pickEpisodeFromList(
  episodes: readonly DanmakuEpisodeOption[],
  epNum: number,
  epTitle?: string,
): DanmakuEpisodeOption | undefined {
  if (!episodes.length) return undefined;
  if (epTitle) {
    const dateMatch = /(?:19|20)\d{6}/.exec(epTitle);
    if (dateMatch) {
      const compact = dateMatch[0];
      const dashed = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
      const found = episodes.find((e) => e.episodeTitle.includes(compact) || e.episodeTitle.includes(dashed));
      if (found) return found;
    }
  }
  const byNum = episodes.find((e) => e.episodeNumber === epNum);
  if (byNum) return byNum;
  if (epNum > 0 && epNum <= episodes.length) return episodes[epNum - 1];
  return episodes[0];
}

export function useDanmakuSession(args: {
  active: boolean;
  sourceId: string;
  videoId: number | undefined;
  episodeNum: number;
  episodes: readonly Episode[];
  videoTitle: string;
  playKey: string;
  playingKey: string;
  paused: boolean;
  hasNativeCap: boolean;
  playDanmaku?: PlayDanmakuSource;
}): DanmakuController {
  const {
    active, sourceId, videoId, episodeNum, episodes, videoTitle,
    playKey, playingKey, paused, hasNativeCap, playDanmaku,
  } = args;
  const config = useDanmakuConfig();
  const [reloadNonce, setReloadNonce] = useState(0);
  const [forceMatchNonce, setForceMatchNonce] = useState(0);
  const [offsetSec, setOffsetState] = useState(0);
  const [status, setStatus] = useState<DanmakuStatus>("idle");
  const [error, setError] = useState("");
  const [rawItems, setRawItems] = useState<DanmakuItem[]>([]);
  const [totalRaw, setTotalRaw] = useState(0);
  const [matchedServerId, setMatchedServerId] = useState("");
  const [matchedAnimeId, setMatchedAnimeId] = useState("");
  const [matchedTitle, setMatchedTitle] = useState("");
  const [matchedEpisode, setMatchedEpisode] = useState("");
  const [matchedEpisodes, setMatchedEpisodes] = useState<DanmakuEpisodeOption[]>([]);
  const [sourceKind, setSourceKind] = useState<"none" | "native" | "server">("none");

  const activeScopeKey = `${sourceId}:${videoId ?? 0}:${episodeNum}:${playKey}`;
  const scopeRef = useRef(activeScopeKey);
  scopeRef.current = activeScopeKey;
  const forceServerRef = useRef(false);
  const unlockedScopeRef = useRef("");
  const loadedScopeRef = useRef("");
  if (activeScopeKey && playingKey === playKey && !paused) {
    unlockedScopeRef.current = activeScopeKey;
  }
  const isPlayUnlocked = Boolean(
    activeScopeKey && playingKey === playKey && (!paused || unlockedScopeRef.current === activeScopeKey),
  );

  const curEpTitle = useMemo(
    () => episodes.find((e) => e.ep_num === episodeNum)?.title || "",
    [episodes, episodeNum],
  );
  const totalEpisodes = episodes.length || undefined;

  useEffect(() => {
    setOffsetState(videoId ? getDanmakuOffset(sourceId, videoId, episodeNum) : 0);
  }, [sourceId, videoId, episodeNum]);

  const enabledServers = useMemo(() => getEnabledDanmakuServers(config), [config]);
  const hasConfiguredServers = enabledServers.length > 0;
  const autoLoadThisSource = Boolean(
    config.autoMatchMode === "all" || (sourceId && config.autoLoadSources[sourceId] === true),
  );

  const filteredItems = useMemo(
    () => filterDanmakuItems(rawItems, config),
    [
      rawItems,
      config.blockScroll,
      config.blockTop,
      config.blockBottom,
      config.blockColor,
      config.blockedKeywords,
      config.mergeDuplicates,
    ],
  );

  const applyEntry = useCallback((entry: CachedEntry) => {
    setRawItems(entry.items);
    setTotalRaw(entry.totalRaw);
    setMatchedServerId(entry.serverId);
    setMatchedAnimeId(entry.animeId);
    setMatchedTitle(entry.title);
    setMatchedEpisode(entry.episodeTitle);
    setMatchedEpisodes(entry.episodes);
    setSourceKind(entry.sourceKind);
    setError("");
    setStatus(entry.items.length > 0 ? "ready" : "empty");
  }, []);

  const resetView = useCallback((nextStatus: DanmakuStatus) => {
    setRawItems([]);
    setTotalRaw(0);
    setMatchedServerId("");
    setMatchedAnimeId("");
    setMatchedTitle("");
    setMatchedEpisode("");
    setMatchedEpisodes([]);
    setSourceKind("none");
    setError("");
    setStatus(nextStatus);
  }, []);

  useEffect(() => {
    if (!active || !videoId) {
      if (!videoId) {
        loadedScopeRef.current = "";
        resetView("idle");
      }
      return;
    }
    if (!config.enabled) {
      if (loadedScopeRef.current !== activeScopeKey) {
        loadedScopeRef.current = "";
        resetView("idle");
      }
      return;
    }
    const localScope = activeScopeKey;
    const isStale = () => scopeRef.current !== localScope;
    const isForced = forceServerRef.current;
    forceServerRef.current = false;

    if (!isForced && loadedScopeRef.current === localScope) {
      return;
    }

    const nativeInline = extractInlineNativeItems(playDanmaku);
    const nativeUrl = typeof playDanmaku === "string"
      ? playDanmaku
      : (playDanmaku && !Array.isArray(playDanmaku) ? playDanmaku.url : undefined);
    const nativeHeaders = (playDanmaku && typeof playDanmaku === "object" && !Array.isArray(playDanmaku) && playDanmaku.headers)
      ? (playDanmaku.headers as Record<string, string>)
      : null;

    if (!isForced && nativeInline && nativeInline.length > 0) {
      loadedScopeRef.current = localScope;
      applyEntry({
        items: nativeInline,
        totalRaw: nativeInline.length,
        serverId: "",
        animeId: "",
        title: videoTitle,
        episodeTitle: curEpTitle,
        episodes: [],
        sourceKind: "native",
      });
      return;
    }

    const savedBinding = getDanmakuBinding(sourceId, videoId);
    const hasValidBinding = Boolean(savedBinding?.serverId && savedBinding?.animeId);
    const wantExternal = isForced || (
      hasConfiguredServers
      && shouldAutoLoadDanmaku(config, sourceId, hasValidBinding)
    );
    const wantNative = Boolean(nativeUrl || hasNativeCap);

    if (!wantNative && !wantExternal) {
      loadedScopeRef.current = "";
      resetView("idle");
      return;
    }

    if (!isForced && !isPlayUnlocked && !wantNative) {
      if (loadedScopeRef.current !== localScope) resetView("waiting");
      return;
    }

    let cancelled = false;
    const delayMs = isForced ? 0 : (hasValidBinding || wantNative ? 150 : STABLE_DELAY_MS);
    setStatus("waiting");

    const timer = window.setTimeout(() => {
      if (cancelled || isStale()) return;

      void (async () => {
        setStatus("loading");
        setError("");
        try {
          if (!isForced && wantNative) {
            let nativeRes: DanmakuFetchResult | null = null;
            if (nativeUrl) {
              nativeRes = await api.danmakuFetchUrl({ url: nativeUrl, headers: nativeHeaders, allowLocalHttp: false });
            } else if (hasNativeCap) {
              nativeRes = await api.danmakuSourceFetch(videoId, episodeNum);
            }
            if (cancelled || isStale()) return;
            if (nativeRes && nativeRes.items.length > 0) {
              loadedScopeRef.current = localScope;
              applyEntry({
                items: nativeRes.items,
                totalRaw: nativeRes.totalRaw,
                serverId: "",
                animeId: "",
                title: videoTitle,
                episodeTitle: curEpTitle,
                episodes: [],
                sourceKind: "native",
              });
              return;
            }
          }

          if (!wantExternal || !videoTitle.trim()) {
            if (!cancelled && !isStale()) resetView("empty");
            return;
          }

          const chConvert = resolveChConvert();
          // 1) Try saved series binding first to skip slow search on episode switches.
          if (savedBinding?.serverId && savedBinding.animeId) {
            const boundServer = getDanmakuServerById(savedBinding.serverId);
            if (boundServer && boundServer.enabled) {
              let eps = savedBinding.episodes;
              if (!eps.length) {
                eps = await api.danmakuBangumi({
                  serverUrl: boundServer.url,
                  token: boundServer.token,
                  allowLocalHttp: boundServer.allowLocalHttp,
                  animeId: savedBinding.animeId,
                });
                if (cancelled || isStale()) return;
              }
              const targetEp = pickEpisodeFromList(eps, episodeNum, curEpTitle);
              if (targetEp) {
                const cKey = `${boundServer.id}:${targetEp.episodeId}`;
                const cached = !isForced ? commentCache.get(cKey) : undefined;
                if (cached) {
                  loadedScopeRef.current = localScope;
                  applyEntry(cached);
                  return;
                }
                const fetched = await api.danmakuFetchComments({
                  serverUrl: boundServer.url,
                  token: boundServer.token,
                  allowLocalHttp: boundServer.allowLocalHttp,
                  episodeId: targetEp.episodeId,
                  chConvert,
                });
                if (cancelled || isStale()) return;
                const entry: CachedEntry = {
                  items: fetched.items,
                  totalRaw: fetched.totalRaw,
                  serverId: boundServer.id,
                  animeId: savedBinding.animeId,
                  title: savedBinding.animeTitle || videoTitle,
                  episodeTitle: targetEp.episodeTitle,
                  episodes: eps,
                  sourceKind: "server",
                };
                putCache(cKey, entry);
                saveDanmakuBinding(sourceId, videoId, {
                  serverId: boundServer.id,
                  animeId: savedBinding.animeId,
                  animeTitle: savedBinding.animeTitle || videoTitle,
                  episodes: eps,
                  manual: savedBinding.manual,
                });
                loadedScopeRef.current = localScope;
                applyEntry(entry);
                return;
              }
            }
          }

          // 2) Auto-match across enabled servers in user priority order.
          let lastErr = "";
          for (const srv of enabledServers) {
            if (cancelled || isStale()) return;
            try {
              const matched = await api.danmakuMatch({
                serverUrl: srv.url,
                token: srv.token,
                allowLocalHttp: srv.allowLocalHttp,
                title: videoTitle,
                episode: episodeNum,
                episodeTitle: curEpTitle || null,
                totalEpisodes: totalEpisodes ?? null,
              });
              if (cancelled || isStale()) return;
              if (!matched.matched || !matched.episodeId) continue;
              const cKey = `${srv.id}:${matched.episodeId}`;
              const cached = !isForced ? commentCache.get(cKey) : undefined;
              if (cached) {
                loadedScopeRef.current = localScope;
                applyEntry(cached);
                return;
              }
              const fetched = await api.danmakuFetchComments({
                serverUrl: srv.url,
                token: srv.token,
                allowLocalHttp: srv.allowLocalHttp,
                episodeId: matched.episodeId,
                chConvert,
              });
              if (cancelled || isStale()) return;
              const entry: CachedEntry = {
                items: fetched.items,
                totalRaw: fetched.totalRaw,
                serverId: srv.id,
                animeId: matched.animeId || "",
                title: matched.animeTitle || videoTitle,
                episodeTitle: matched.episodeTitle || "",
                episodes: matched.episodes || [],
                sourceKind: "server",
              };
              putCache(cKey, entry);
              if (matched.animeId) {
                saveDanmakuBinding(sourceId, videoId, {
                  serverId: srv.id,
                  animeId: matched.animeId,
                  animeTitle: matched.animeTitle || videoTitle,
                  episodes: matched.episodes || [],
                  manual: false,
                });
              }
              loadedScopeRef.current = localScope;
              applyEntry(entry);
              // Prefetch full episode list in background after comments are already visible so next episode skips match().
              if (matched.animeId && (!matched.episodes || matched.episodes.length === 0)) {
                const prefetchScope = localScope;
                const prefetchSourceId = sourceId;
                const prefetchVideoId = videoId;
                const prefetchServer = srv;
                const prefetchAnimeId = matched.animeId;
                const prefetchAnimeTitle = matched.animeTitle || videoTitle;
                void api.danmakuBangumi({
                  serverUrl: prefetchServer.url,
                  token: prefetchServer.token,
                  allowLocalHttp: prefetchServer.allowLocalHttp,
                  animeId: prefetchAnimeId,
                }).then((eps) => {
                  if (!eps.length) return;
                  const existing = getDanmakuBinding(prefetchSourceId, prefetchVideoId);
                  if (existing && existing.manual && existing.animeId !== prefetchAnimeId) return;
                  saveDanmakuBinding(prefetchSourceId, prefetchVideoId, {
                    serverId: prefetchServer.id,
                    animeId: prefetchAnimeId,
                    animeTitle: prefetchAnimeTitle,
                    episodes: eps,
                    manual: existing?.manual ?? false,
                  });
                  if (scopeRef.current === prefetchScope) {
                    setMatchedEpisodes(eps);
                  }
                }).catch(() => {});
              }
              return;
            } catch (e) {
              lastErr = e instanceof Error ? e.message : String(e ?? "");
            }
          }

          if (!cancelled && !isStale()) {
            if (lastErr) {
              setStatus("error");
              setError(lastErr);
            } else {
              resetView("empty");
            }
          }
        } catch (e) {
          if (!cancelled && !isStale()) {
            setStatus("error");
            setError(e instanceof Error ? e.message : String(e ?? ""));
          }
        }
      })();
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active,
    activeScopeKey,
    videoId,
    episodeNum,
    videoTitle,
    curEpTitle,
    playingKey,
    playKey,
    isPlayUnlocked,
    config.enabled,
    config.autoMatchMode,
    autoLoadThisSource,
    hasConfiguredServers,
    hasNativeCap,
    playDanmaku,
    reloadNonce,
    forceMatchNonce,
  ]);

  const setVisible = useCallback((on: boolean) => {
    updateDanmakuConfig({ enabled: on });
  }, []);

  const setOffsetSec = useCallback((sec: number) => {
    const clamped = Math.round(Math.max(-600, Math.min(600, sec)) * 10) / 10;
    setOffsetState(clamped);
    if (videoId) setDanmakuOffset(sourceId, videoId, episodeNum, clamped);
  }, [sourceId, videoId, episodeNum]);

  const toggleAutoLoadThisSource = useCallback((on: boolean) => {
    if (!sourceId) return;
    setSourceDanmakuAutoLoad(sourceId, on);
    if (on) {
      forceServerRef.current = true;
      setForceMatchNonce((n) => n + 1);
    }
  }, [sourceId]);

  const reload = useCallback((force = true) => {
    loadedScopeRef.current = "";
    forceServerRef.current = force;
    setReloadNonce((n) => n + 1);
  }, []);

  const bindEpisode = useCallback((
    server: DanmakuServer,
    animeId: string,
    animeTitle: string,
    eps: DanmakuEpisodeOption[],
    episode: DanmakuEpisodeOption,
  ) => {
    if (!videoId) return;
    const localScope = scopeRef.current;
    saveDanmakuBinding(sourceId, videoId, {
      serverId: server.id,
      animeId,
      animeTitle,
      episodes: eps,
      manual: true,
    });
    setStatus("loading");
    setError("");
    void api.danmakuFetchComments({
      serverUrl: server.url,
      token: server.token,
      allowLocalHttp: server.allowLocalHttp,
      episodeId: episode.episodeId,
      chConvert: resolveChConvert(),
    }).then((fetched) => {
      if (scopeRef.current !== localScope) return;
      const entry: CachedEntry = {
        items: fetched.items,
        totalRaw: fetched.totalRaw,
        serverId: server.id,
        animeId,
        title: animeTitle,
        episodeTitle: episode.episodeTitle,
        episodes: eps,
        sourceKind: "server",
      };
      putCache(`${server.id}:${episode.episodeId}`, entry);
      loadedScopeRef.current = localScope;
      applyEntry(entry);
    }).catch((e) => {
      if (scopeRef.current !== localScope) return;
      setStatus("error");
      setError(e instanceof Error ? e.message : String(e ?? ""));
    });
  }, [sourceId, videoId, applyEntry]);

  const clearBinding = useCallback(() => {
    if (!videoId) return;
    loadedScopeRef.current = "";
    clearDanmakuBinding(sourceId, videoId);
    resetView("idle");
  }, [sourceId, videoId, resetView]);

  const renderStyle = useMemo(() => ({
    opacity: config.opacity,
    fontSize: config.fontSize,
    area: config.area,
    speed: config.speed,
    maxOnScreen: config.maxOnScreen,
  }), [config.opacity, config.fontSize, config.area, config.speed, config.maxOnScreen]);

  const canvasProps = useMemo<DanmakuCanvasProps>(() => ({
    items: filteredItems,
    visible: config.enabled && active && filteredItems.length > 0,
    offsetSec,
    style: renderStyle,
  }), [filteredItems, config.enabled, active, offsetSec, renderStyle]);

  return {
    config,
    enabled: config.enabled,
    visible: config.enabled,
    setVisible,
    status,
    error,
    rawCount: totalRaw,
    filteredCount: filteredItems.length,
    matchedServerId,
    matchedAnimeId,
    matchedTitle,
    matchedEpisode,
    episodes: matchedEpisodes,
    sourceKind,
    videoTitle,
    episodeNum,
    offsetSec,
    setOffsetSec,
    autoLoadThisSource,
    toggleAutoLoadThisSource,
    hasConfiguredServers,
    reload,
    bindEpisode,
    clearBinding,
    canvasProps,
  };
}
