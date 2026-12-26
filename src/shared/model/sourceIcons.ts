import { useEffect, useSyncExternalStore } from "react";
import { api, hasBrowsableSourceOrigin, type InstalledSourceSummary } from "../api/api";
import { isDemoOfflineSource } from "../lib/demoSource";

type IconSourceLike = Pick<InstalledSourceSummary, "id" | "origins"> & {
  runtimeKind?: string;
};

const iconCache = new Map<string, string | null>();
const queuedIds = new Set<string>();
const pendingQueue: string[] = [];
const listeners = new Set<() => void>();
let activeRequests = 0;
let cacheEpoch = 0;
let snapshotVersion = 0;
const MAX_CONCURRENT = 3;

function emit() {
  snapshotVersion += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getVersion() {
  return snapshotVersion;
}

function canFetchIcon(source: IconSourceLike | null | undefined): source is IconSourceLike {
  if (!source || !source.id) return false;
  if (isDemoOfflineSource({ id: source.id })) return false;
  return hasBrowsableSourceOrigin(source.origins);
}

function pumpQueue() {
  while (activeRequests < MAX_CONCURRENT && pendingQueue.length > 0) {
    const id = pendingQueue.shift();
    if (!id) continue;
    if (iconCache.has(id)) {
      queuedIds.delete(id);
      continue;
    }
    const epoch = cacheEpoch;
    activeRequests += 1;
    void api.sourceIconGet(id)
      .then((uri) => {
        if (epoch !== cacheEpoch) return;
        iconCache.set(id, uri);
        emit();
      })
      .finally(() => {
        activeRequests = Math.max(0, activeRequests - 1);
        queuedIds.delete(id);
        pumpQueue();
      });
  }
}

export function clearSourceIconMemoryCache() {
  cacheEpoch += 1;
  iconCache.clear();
  queuedIds.clear();
  pendingQueue.length = 0;
  emit();
}

if (typeof window !== "undefined") {
  window.addEventListener("hg:home-cache-clear", clearSourceIconMemoryCache);
}

/** Batch-load already disk-cached icons in one IPC round-trip (zero network). */
export function primeCachedSourceIcons(sources: readonly IconSourceLike[] | null | undefined) {
  if (!sources || sources.length === 0) return;
  const ids: string[] = [];
  for (const src of sources) {
    if (canFetchIcon(src) && !iconCache.has(src.id)) {
      ids.push(src.id);
    }
  }
  if (!ids.length) return;
  const epoch = cacheEpoch;
  void api.sourceIconsCached(ids).then((map) => {
    if (epoch !== cacheEpoch) return;
    let changed = false;
    for (const [id, uri] of Object.entries(map)) {
      if (typeof uri === "string" && uri.startsWith("data:image/") && iconCache.get(id) !== uri) {
        iconCache.set(id, uri);
        changed = true;
      }
    }
    if (changed) emit();
  });
}

export function requestSourceIcon(source: IconSourceLike | null | undefined) {
  if (!canFetchIcon(source)) return;
  if (iconCache.has(source.id) || queuedIds.has(source.id)) return;
  queuedIds.add(source.id);
  pendingQueue.push(source.id);
  pumpQueue();
}

export function useSourceIcon(source: IconSourceLike | null | undefined): string | null {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  const id = source?.id ?? "";
  const eligible = canFetchIcon(source);
  const cached = id ? iconCache.get(id) : undefined;

  useEffect(() => {
    if (!eligible || !source || iconCache.has(source.id)) return;
    requestSourceIcon(source);
  }, [eligible, id, cached, source]);

  return typeof cached === "string" ? cached : null;
}
