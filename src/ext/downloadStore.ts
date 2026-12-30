import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import type { Episode } from "../shared/api/types";
import { tr } from "../shared/i18n";
import { formatUserError } from "../shared/api/errorFormat";
import { showToast } from "../shared/model/store";

export type DownloadTaskStatus =
  | "queued"
  | "downloading"
  | "merging"
  | "awaitingTranscode"
  | "transcoding"
  | "completed"
  | "failed"
  | "cancelled";

export type DownloadTranscodePlan = {
  targetWidth: number;
  targetHeight: number;
  targetFps: number;
  targetVideoCodec: string;
  targetAudioRate: number;
  targetAudioChannels: number;
  mismatchedCount: number;
  totalEpisodes: number;
  reasonDetail: string;
};

export type DownloadTaskSnapshot = {
  id: string;
  title: string;
  videoId: number;
  status: DownloadTaskStatus;
  mergeEpisodes: boolean;
  totalEpisodes: number;
  completedEpisodes: number;
  episodeRangeLabel?: string | null;
  currentEpisodeEp?: number | null;
  currentEpisodeTitle?: string | null;
  downloadedBytes: number;
  totalBytes?: number | null;
  segmentDone: number;
  segmentTotal: number;
  progress: number;
  outputPath?: string | null;
  outputIsDir: boolean;
  mergeFallbackReason?: string | null;
  transcodePrompt?: DownloadTranscodePlan | null;
  usedFfmpeg: boolean;
  error?: string | null;
  createdAtMs: number;
  finishedAtMs?: number | null;
};

export type DownloadFfmpegSource = "custom" | "auto" | "none";

export type DownloadSettings = {
  downloadDir: string;
  cacheDir: string;
  keepEpisodeCache: boolean;
  ffmpegCustomPath: string;
  ffmpegAvailable: boolean;
  ffmpegResolvedPath?: string | null;
  ffmpegSource: DownloadFfmpegSource;
  revealSupported: boolean;
};

export type DownloadSettingsUpdate = {
  downloadDir: string;
  ffmpegCustomPath?: string;
  keepEpisodeCache?: boolean;
};

export type DownloadEpisodeInput = {
  ep: number;
  title?: string;
  streamUrl?: string;
};

export type DownloadPickerContext = {
  videoId: number;
  title: string;
  currentEp: number;
  currentStreamUrl?: string;
  episodes: Episode[];
  preferHevc: boolean;
  preferQuality?: string;
};

export type DownloadModalTab = "picker" | "queue" | "settings";

export type DownloadModalState = {
  open: boolean;
  tab: DownloadModalTab;
  context: DownloadPickerContext | null;
};

function hasTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

let tasks: DownloadTaskSnapshot[] = [];
let settings: DownloadSettings | null = null;
let modalState: DownloadModalState = { open: false, tab: "queue", context: null };
let eventsBound = false;
let unlistenUpdate: UnlistenFn | null = null;
let unlistenRemoved: UnlistenFn | null = null;

const stateListeners = new Set<() => void>();

function notify(): void {
  for (const fn of stateListeners) fn();
}

function upsertTask(next: DownloadTaskSnapshot): void {
  const idx = tasks.findIndex((t) => t.id === next.id);
  if (idx >= 0) {
    const copy = tasks.slice();
    copy[idx] = next;
    tasks = copy;
  } else {
    tasks = [next, ...tasks];
  }
  notify();
}

export async function ensureDownloadBridgeReady(): Promise<void> {
  if (!hasTauriRuntime()) return;
  if (!eventsBound) {
    eventsBound = true;
    try {
      unlistenUpdate = await listen<DownloadTaskSnapshot>("hg:download-update", (ev) => {
        if (ev.payload) upsertTask(ev.payload);
      });
      unlistenRemoved = await listen<string>("hg:download-removed", (ev) => {
        if (ev.payload) {
          tasks = tasks.filter((t) => t.id !== ev.payload);
          notify();
        }
      });
    } catch {
      eventsBound = false;
    }
  }
  await refreshDownloads();
}

export function disposeDownloadBridge(): void {
  unlistenUpdate?.();
  unlistenRemoved?.();
  unlistenUpdate = null;
  unlistenRemoved = null;
  eventsBound = false;
}

export async function refreshDownloads(): Promise<void> {
  if (!hasTauriRuntime()) return;
  try {
    const list = await invoke<DownloadTaskSnapshot[]>("download_list");
    tasks = Array.isArray(list) ? list : [];
    notify();
  } catch {
    // Keep existing task list when polling fails.
  }
}

export async function refreshDownloadSettings(): Promise<DownloadSettings | null> {
  if (!hasTauriRuntime()) return null;
  try {
    const s = await invoke<DownloadSettings>("download_settings_get");
    settings = s;
    notify();
    return s;
  } catch {
    return settings;
  }
}

export async function updateDownloadSettings(
  update: DownloadSettingsUpdate,
  toastMessage?: string,
): Promise<boolean> {
  if (!hasTauriRuntime()) {
    showToast(tr("ext.downloadDesktopOnly"));
    return false;
  }
  try {
    const s = await invoke<DownloadSettings>("download_settings_set", {
      settings: update,
    });
    settings = s;
    notify();
    if (toastMessage) {
      showToast(toastMessage);
    }
    return true;
  } catch (err) {
    showToast(formatUserError(err));
    return false;
  }
}

export async function openDownloadCacheDir(): Promise<void> {
  if (!hasTauriRuntime()) {
    showToast(tr("ext.downloadDesktopOnly"));
    return;
  }
  try {
    await invoke("download_open_cache_dir");
  } catch (err) {
    showToast(formatUserError(err));
  }
}

export async function startDownloadTask(params: {
  videoId: number;
  title: string;
  mergeEpisodes: boolean;
  episodes: DownloadEpisodeInput[];
  preferHevc: boolean;
  preferQuality?: string;
  episodeRangeLabel?: string;
}): Promise<string | null> {
  if (!hasTauriRuntime()) {
    showToast(tr("ext.downloadDesktopOnly"));
    return null;
  }
  await ensureDownloadBridgeReady();
  try {
    const taskId = await invoke<string>("download_start", { request: params });
    showToast(tr("ext.downloadStarted"));
    await refreshDownloads();
    return taskId;
  } catch (err) {
    showToast(formatUserError(err));
    return null;
  }
}

export async function cancelDownloadTask(id: string): Promise<void> {
  if (!hasTauriRuntime()) return;
  try {
    await invoke("download_cancel", { id });
    await refreshDownloads();
  } catch (err) {
    showToast(formatUserError(err));
  }
}

export async function confirmDownloadTranscode(id: string, accept: boolean): Promise<boolean> {
  if (!hasTauriRuntime()) return false;
  try {
    await invoke("download_confirm_transcode", { id, accept });
    await refreshDownloads();
    return true;
  } catch (err) {
    showToast(formatUserError(err));
    return false;
  }
}

export async function removeDownloadTask(id: string, deleteLocalFiles = false): Promise<boolean> {
  if (!hasTauriRuntime()) return false;
  try {
    await invoke("download_remove", { id, deleteLocalFiles });
    tasks = tasks.filter((t) => t.id !== id);
    notify();
    if (deleteLocalFiles) {
      showToast(tr("ext.downloadRemovedWithTrash"));
    }
    return true;
  } catch (err) {
    showToast(formatUserError(err));
    return false;
  }
}

export async function revealDownloadTask(id: string): Promise<void> {
  if (!hasTauriRuntime()) return;
  try {
    await invoke("download_reveal", { id });
  } catch (err) {
    showToast(formatUserError(err));
  }
}

export function openDownloadPicker(context: DownloadPickerContext): void {
  modalState = { open: true, tab: "picker", context };
  notify();
  void ensureDownloadBridgeReady();
  void refreshDownloadSettings();
}

export function openDownloadQueue(): void {
  modalState = { ...modalState, open: true, tab: "queue" };
  notify();
  void ensureDownloadBridgeReady();
  void refreshDownloadSettings();
}

export function setDownloadModalTab(tab: DownloadModalTab): void {
  if (modalState.tab === tab) return;
  modalState = { ...modalState, tab };
  notify();
}

export function closeDownloadModal(): void {
  if (!modalState.open) return;
  modalState = { ...modalState, open: false };
  notify();
}

function subscribe(fn: () => void): () => void {
  stateListeners.add(fn);
  return () => {
    stateListeners.delete(fn);
  };
}

export function useDownloadTasks(): DownloadTaskSnapshot[] {
  return useSyncExternalStore(subscribe, () => tasks, () => tasks);
}

export function useActiveDownloadCount(): number {
  return useSyncExternalStore(
    subscribe,
    () => tasks.filter(
      (t) =>
        t.status === "queued"
        || t.status === "downloading"
        || t.status === "merging"
        || t.status === "awaitingTranscode"
        || t.status === "transcoding",
    ).length,
    () => 0,
  );
}

export function useDownloadSettings(): DownloadSettings | null {
  return useSyncExternalStore(subscribe, () => settings, () => settings);
}

export function useDownloadModalState(): DownloadModalState {
  return useSyncExternalStore(subscribe, () => modalState, () => modalState);
}
