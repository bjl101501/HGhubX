import { useSyncExternalStore } from "react";

const STORAGE_KEY = "hghubx_ext_video_info_visible";

let visibleState = (() => {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
})();

const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    fn();
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (ev) => {
    if (ev.key !== STORAGE_KEY) return;
    const next = ev.newValue === "1";
    if (visibleState !== next) {
      visibleState = next;
      notify();
    }
  });
}

export function getVideoInfoVisible(): boolean {
  return visibleState;
}

export function setVideoInfoVisible(next: boolean): void {
  if (visibleState === next) return;
  visibleState = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
  } catch {
    // Ignore storage quota / private mode failures.
  }
  notify();
}

export function toggleVideoInfoVisible(): boolean {
  const next = !visibleState;
  setVideoInfoVisible(next);
  return next;
}

export function subscribeVideoInfoVisible(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useVideoInfoVisible(): boolean {
  return useSyncExternalStore(
    subscribeVideoInfoVisible,
    getVideoInfoVisible,
    getVideoInfoVisible,
  );
}
