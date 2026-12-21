import { useSyncExternalStore } from "react";
import { isMobile } from "../../shared/api/api";
import type { DanmakuEpisodeOption, DanmakuServer } from "../../shared/api/types";
import { readStorage, STORAGE_KEYS } from "../../shared/storage/storage";

export type DanmakuAutoMatchMode = "selected" | "all";
export type DanmakuArea = 0.25 | 0.5 | 0.75 | 1;
export type DanmakuSpeed = 0.6 | 1 | 1.35 | 1.7;
export type DanmakuMaxDensity = 25 | 50 | 80 | 120 | 0;

export type DanmakuConfig = {
  enabled: boolean;
  autoMatchMode: DanmakuAutoMatchMode;
  autoLoadSources: Record<string, boolean>;
  servers: DanmakuServer[];
  opacity: number;
  fontSize: number;
  area: DanmakuArea;
  speed: DanmakuSpeed;
  maxOnScreen: DanmakuMaxDensity;
  mergeDuplicates: boolean;
  blockTop: boolean;
  blockBottom: boolean;
  blockScroll: boolean;
  blockColor: boolean;
  blockedKeywords: string[];
};

export type DanmakuSeriesBinding = {
  serverId: string;
  animeId: string;
  animeTitle: string;
  episodes: DanmakuEpisodeOption[];
  manual: boolean;
  updatedAt: number;
  offsets: Record<string, number>;
};

const MAX_BINDINGS = 200;
const MAX_KEYWORDS = 200;
const isTvEdition = import.meta.env.VITE_APP_EDITION === "tv";

function defaultFontSize(): number {
  if (isTvEdition) return 26;
  return isMobile ? 16 : 22;
}

export const DEFAULT_DANMAKU_CONFIG: DanmakuConfig = {
  enabled: true,
  autoMatchMode: "selected",
  autoLoadSources: {},
  servers: [],
  opacity: 0.82,
  fontSize: defaultFontSize(),
  area: 0.5,
  speed: 1,
  maxOnScreen: 50,
  mergeDuplicates: true,
  blockTop: false,
  blockBottom: false,
  blockScroll: false,
  blockColor: false,
  blockedKeywords: [],
};

const VALID_AREAS = new Set<number>([0.25, 0.5, 0.75, 1]);
const VALID_SPEEDS = new Set<number>([0.6, 1, 1.35, 1.7]);
const VALID_DENSITIES = new Set<number>([25, 50, 80, 120, 0]);

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function normalizeServer(raw: unknown): DanmakuServer | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : "";
  const url = typeof o.url === "string" ? o.url.trim() : "";
  if (!id || !url) return null;
  const name = typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 48) : url.slice(0, 48);
  const token = typeof o.token === "string" && o.token.trim() ? o.token.trim() : undefined;
  return {
    id,
    name,
    url,
    ...(token ? { token } : {}),
    allowLocalHttp: Boolean(o.allowLocalHttp),
    enabled: o.enabled !== false,
  };
}

function normalizeConfig(raw: unknown): DanmakuConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_DANMAKU_CONFIG };
  const o = raw as Record<string, unknown>;
  const servers = Array.isArray(o.servers)
    ? o.servers.map(normalizeServer).filter((s): s is DanmakuServer => s !== null)
    : [];
  const autoLoadSources: Record<string, boolean> = {};
  if (o.autoLoadSources && typeof o.autoLoadSources === "object") {
    for (const [k, v] of Object.entries(o.autoLoadSources as Record<string, unknown>)) {
      if (typeof v === "boolean" && k.trim()) autoLoadSources[k] = v;
    }
  }
  const blockedKeywords = Array.isArray(o.blockedKeywords)
    ? [...new Set(
        o.blockedKeywords
          .filter((s): s is string => typeof s === "string")
          .map((s) => s.trim())
          .filter(Boolean),
      )].slice(0, MAX_KEYWORDS)
    : [];
  const rawOpacity = Number(o.opacity);
  const rawFont = Number(o.fontSize);
  const rawArea = Number(o.area);
  const rawSpeed = Number(o.speed);
  const rawMax = Number(o.maxOnScreen);
  return {
    enabled: o.enabled !== false,
    autoMatchMode: o.autoMatchMode === "all" ? "all" : "selected",
    autoLoadSources,
    servers,
    opacity: Number.isFinite(rawOpacity) ? clamp(rawOpacity, 0.2, 1) : DEFAULT_DANMAKU_CONFIG.opacity,
    fontSize: Number.isFinite(rawFont) ? Math.round(clamp(rawFont, 14, 32)) : DEFAULT_DANMAKU_CONFIG.fontSize,
    area: VALID_AREAS.has(rawArea) ? (rawArea as DanmakuArea) : DEFAULT_DANMAKU_CONFIG.area,
    speed: VALID_SPEEDS.has(rawSpeed) ? (rawSpeed as DanmakuSpeed) : DEFAULT_DANMAKU_CONFIG.speed,
    maxOnScreen: VALID_DENSITIES.has(rawMax) ? (rawMax as DanmakuMaxDensity) : DEFAULT_DANMAKU_CONFIG.maxOnScreen,
    mergeDuplicates: o.mergeDuplicates !== false,
    blockTop: Boolean(o.blockTop),
    blockBottom: Boolean(o.blockBottom),
    blockScroll: Boolean(o.blockScroll),
    blockColor: Boolean(o.blockColor),
    blockedKeywords,
  };
}

function loadConfig(): DanmakuConfig {
  try {
    const raw = readStorage(STORAGE_KEYS.danmakuConfig);
    if (!raw) return { ...DEFAULT_DANMAKU_CONFIG };
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_DANMAKU_CONFIG };
  }
}

function loadBindings(): Record<string, DanmakuSeriesBinding> {
  try {
    const raw = readStorage(STORAGE_KEYS.danmakuBindings);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, DanmakuSeriesBinding>;
  } catch {
    return {};
  }
}

let currentConfig: DanmakuConfig = loadConfig();
let currentBindings: Record<string, DanmakuSeriesBinding> = loadBindings();
const configListeners = new Set<() => void>();
const bindingListeners = new Set<() => void>();

function persistConfig(next: DanmakuConfig): void {
  currentConfig = next;
  try {
    localStorage.setItem(STORAGE_KEYS.danmakuConfig, JSON.stringify(next));
  } catch {
    /* ignore storage quota failures */
  }
  configListeners.forEach((fn) => fn());
}

function persistBindings(next: Record<string, DanmakuSeriesBinding>): void {
  const entries = Object.entries(next);
  if (entries.length > MAX_BINDINGS) {
    entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
    next = Object.fromEntries(entries.slice(0, MAX_BINDINGS));
  }
  currentBindings = next;
  try {
    localStorage.setItem(STORAGE_KEYS.danmakuBindings, JSON.stringify(next));
  } catch {
    /* ignore storage quota failures */
  }
  bindingListeners.forEach((fn) => fn());
}

export function getDanmakuConfig(): DanmakuConfig {
  return currentConfig;
}

export function subscribeDanmakuConfig(listener: () => void): () => void {
  configListeners.add(listener);
  return () => configListeners.delete(listener);
}

export function useDanmakuConfig(): DanmakuConfig {
  return useSyncExternalStore(subscribeDanmakuConfig, getDanmakuConfig, getDanmakuConfig);
}

export function updateDanmakuConfig(patch: Partial<DanmakuConfig>): void {
  persistConfig(normalizeConfig({ ...currentConfig, ...patch }));
}

export function setSourceDanmakuAutoLoad(sourceId: string, enabled: boolean): void {
  const id = sourceId.trim();
  if (!id) return;
  persistConfig({
    ...currentConfig,
    autoLoadSources: { ...currentConfig.autoLoadSources, [id]: enabled },
  });
}

export function shouldAutoLoadDanmaku(config: DanmakuConfig, sourceId: string, hasBinding: boolean): boolean {
  if (!config.enabled) return false;
  if (hasBinding) return true;
  if (config.autoMatchMode === "all") return true;
  return Boolean(sourceId && config.autoLoadSources[sourceId] === true);
}

export function createDanmakuServerId(): string {
  return `dm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function addDanmakuServer(server: Omit<DanmakuServer, "id"> & { id?: string }): DanmakuServer | null {
  const normalized = normalizeServer({ ...server, id: server.id || createDanmakuServerId() });
  if (!normalized) return null;
  persistConfig({ ...currentConfig, servers: [...currentConfig.servers, normalized] });
  return normalized;
}

export function updateDanmakuServer(id: string, patch: Partial<Omit<DanmakuServer, "id">>): void {
  const next = currentConfig.servers.map((srv) => {
    if (srv.id !== id) return srv;
    const merged = normalizeServer({ ...srv, ...patch, id });
    return merged ?? srv;
  });
  persistConfig({ ...currentConfig, servers: next });
}

export function removeDanmakuServer(id: string): void {
  persistConfig({ ...currentConfig, servers: currentConfig.servers.filter((srv) => srv.id !== id) });
}

export function moveDanmakuServer(id: string, delta: -1 | 1): void {
  const idx = currentConfig.servers.findIndex((s) => s.id === id);
  const nextIdx = idx + delta;
  if (idx < 0 || nextIdx < 0 || nextIdx >= currentConfig.servers.length) return;
  const list = [...currentConfig.servers];
  const [item] = list.splice(idx, 1);
  list.splice(nextIdx, 0, item);
  persistConfig({ ...currentConfig, servers: list });
}

export function danmakuSeriesKey(sourceId: string, videoId: number): string {
  return `${sourceId || "default"}:${videoId}`;
}

export function getDanmakuBinding(sourceId: string, videoId: number): DanmakuSeriesBinding | null {
  if (!videoId) return null;
  return currentBindings[danmakuSeriesKey(sourceId, videoId)] ?? null;
}

export function saveDanmakuBinding(
  sourceId: string,
  videoId: number,
  binding: Omit<DanmakuSeriesBinding, "updatedAt" | "offsets"> & { offsets?: Record<string, number> },
): void {
  if (!videoId) return;
  const key = danmakuSeriesKey(sourceId, videoId);
  const prev = currentBindings[key];
  persistBindings({
    ...currentBindings,
    [key]: {
      ...binding,
      offsets: binding.offsets ?? prev?.offsets ?? {},
      updatedAt: Date.now(),
    },
  });
}

export function clearDanmakuBinding(sourceId: string, videoId: number): void {
  if (!videoId) return;
  const key = danmakuSeriesKey(sourceId, videoId);
  if (!(key in currentBindings)) return;
  const next = { ...currentBindings };
  delete next[key];
  persistBindings(next);
}

export function getDanmakuOffset(sourceId: string, videoId: number, epNum: number): number {
  const binding = getDanmakuBinding(sourceId, videoId);
  const val = binding?.offsets?.[String(epNum)];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

export function setDanmakuOffset(sourceId: string, videoId: number, epNum: number, offsetSec: number): void {
  if (!videoId) return;
  const key = danmakuSeriesKey(sourceId, videoId);
  const prev = currentBindings[key];
  const rounded = Math.round(clamp(offsetSec, -600, 600) * 10) / 10;
  const nextOffsets = { ...(prev?.offsets ?? {}) };
  if (rounded === 0) delete nextOffsets[String(epNum)];
  else nextOffsets[String(epNum)] = rounded;
  if (!prev) {
    if (rounded === 0) return;
    persistBindings({
      ...currentBindings,
      [key]: {
        serverId: "",
        animeId: "",
        animeTitle: "",
        episodes: [],
        manual: false,
        updatedAt: Date.now(),
        offsets: nextOffsets,
      },
    });
    return;
  }
  persistBindings({
    ...currentBindings,
    [key]: { ...prev, offsets: nextOffsets, updatedAt: Date.now() },
  });
}

export function subscribeDanmakuBindings(listener: () => void): () => void {
  bindingListeners.add(listener);
  return () => bindingListeners.delete(listener);
}

export function getDanmakuServerById(id: string): DanmakuServer | undefined {
  return currentConfig.servers.find((s) => s.id === id);
}

export function getEnabledDanmakuServers(config: DanmakuConfig = currentConfig): DanmakuServer[] {
  return config.servers.filter((s) => s.enabled && s.url.trim().length > 0);
}
