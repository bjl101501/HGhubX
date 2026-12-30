import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { api, type InstalledSourceSummary } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import { N_, tr } from "../shared/i18n";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import { ACTION_TOAST_SLOT, showToast } from "../shared/model/store";

export const SOURCE_HUB_URL = "https://hub.zxsos.codes/";

export type SourceHubAuthor = {
  id: string;
  nickname: string;
  createdAt?: string | null;
};

export type SourceHubStatus = {
  authed: boolean;
  isAdmin: boolean;
  channelFrozen: boolean;
  telegramBound: boolean;
  points: number;
  author: SourceHubAuthor | null;
  unlockedSlugs: string[];
  hasSavedKey: boolean;
};

export type SourceHubItem = {
  slug: string;
  baseManifestId?: string | null;
  groupId?: string | null;
  groupName?: string | null;
  name: string;
  version: string;
  description: string;
  topics: string[];
  authorNote?: string | null;
  author?: string | null;
  authorId?: string | null;
  authorNickname?: string | null;
  networkMode?: string | null;
  origins: string[];
  capabilities: string[];
  signatureStatus?: string | null;
  rawBytes: number;
  importCount: number;
  likeCount: number;
  unavailableCount: number;
  commentCount: number;
  healthWarning: boolean;
  isFeatured: boolean;
  isAdult: boolean;
  updatedAt?: string | null;
};

export type SourceHubCatalogResponse = {
  items: SourceHubItem[];
};

export type SourceHubInstallOutcome =
  | { status: "installed"; summary: InstalledSourceSummary }
  | {
    status: "unlockRequired";
    cost: number;
    balance: number;
    missingSlugs: string[];
    message: string;
  }
  | { status: "authRequired"; message: string };

export type SourceHubUnlockPrompt = {
  item: SourceHubItem;
  cost: number;
  balance: number;
  missingSlugs: string[];
  message: string;
  activate: boolean;
};

export type SourceHubState = {
  open: boolean;
  items: SourceHubItem[];
  catalogLoading: boolean;
  catalogError: string | null;
  catalogLoadedAt: number;
  status: SourceHubStatus | null;
  statusLoading: boolean;
  authBusy: boolean;
  authError: string | null;
  authPromptNeeded: boolean;
  busySlugs: Record<string, boolean>;
  bulkUpdating: boolean;
  bulkProgress: { done: number; total: number; currentName: string } | null;
  unlockPrompt: SourceHubUnlockPrompt | null;
  unlockBusy: boolean;
};

let state: SourceHubState = {
  open: false,
  items: [],
  catalogLoading: false,
  catalogError: null,
  catalogLoadedAt: 0,
  status: null,
  statusLoading: false,
  authBusy: false,
  authError: null,
  authPromptNeeded: false,
  busySlugs: {},
  bulkUpdating: false,
  bulkProgress: null,
  unlockPrompt: null,
  unlockBusy: false,
};

const listeners = new Set<() => void>();
let catalogInflight: Promise<void> | null = null;
let statusInflight: Promise<void> | null = null;
let backgroundPreloaded = false;

function setState(patch: Partial<SourceHubState>): void {
  state = { ...state, ...patch };
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useSourceHubState(): SourceHubState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

function parseVersionParts(raw: string): { nums: number[]; pre: string } {
  const cleaned = (raw || "").trim().replace(/^[vV]/, "");
  const [core, pre = ""] = cleaned.split("-", 2);
  const nums = core.split(".").map((part) => {
    const m = /^(\d+)/.exec(part.trim());
    return m ? Number.parseInt(m[1], 10) : 0;
  });
  return { nums, pre: pre.trim().toLowerCase() };
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i += 1) {
    const na = pa.nums[i] ?? 0;
    const nb = pb.nums[i] ?? 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre !== pb.pre) return pa.pre > pb.pre ? 1 : -1;
  return 0;
}

export function isNewerVersion(remoteVersion: string, localVersion: string): boolean {
  if (!remoteVersion.trim()) return false;
  if (!localVersion.trim()) return true;
  return compareVersions(remoteVersion, localVersion) > 0;
}

export type HubSourceMatch = {
  installed: InstalledSourceSummary | null;
  updatable: boolean;
};

export function matchHubItemsWithInstalled(
  items: SourceHubItem[],
  installed: InstalledSourceSummary[],
): {
  bySlug: Map<string, HubSourceMatch>;
  updatable: Array<{ item: SourceHubItem; installed: InstalledSourceSummary }>;
  installedCount: number;
} {
  const byId = new Map<string, InstalledSourceSummary>();
  for (const src of installed) {
    byId.set(src.id, src);
  }
  const bySlug = new Map<string, HubSourceMatch>();
  const updatable: Array<{ item: SourceHubItem; installed: InstalledSourceSummary }> = [];
  const seenInstalledIds = new Set<string>();

  for (const item of items) {
    const matched = byId.get(item.slug)
      ?? (item.baseManifestId ? byId.get(item.baseManifestId) : undefined)
      ?? null;
    const canUpdate = Boolean(matched && isNewerVersion(item.version, matched.version));
    bySlug.set(item.slug, { installed: matched, updatable: canUpdate });
    if (matched && !seenInstalledIds.has(matched.id)) {
      seenInstalledIds.add(matched.id);
      if (canUpdate) {
        updatable.push({ item, installed: matched });
      }
    }
  }

  return { bySlug, updatable, installedCount: seenInstalledIds.size };
}

export function openSourceHub(): void {
  setState({ open: true, authPromptNeeded: false });
  const stale = Date.now() - state.catalogLoadedAt > 60_000 || state.items.length === 0;
  if (stale) {
    void refreshSourceHubCatalog(false);
  }
  void refreshSourceHubStatus();
}

export function closeSourceHub(): void {
  setState({ open: false, unlockPrompt: null, authError: null });
}

export function dismissUnlockPrompt(): void {
  setState({ unlockPrompt: null });
}

export function preloadSourceHubCatalogOnce(): void {
  if (backgroundPreloaded) return;
  backgroundPreloaded = true;
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  void refreshSourceHubCatalog(false, true);
}

export async function refreshSourceHubCatalog(force = false, silent = false): Promise<void> {
  if (catalogInflight && !force) return catalogInflight;
  setState({ catalogLoading: true, ...(silent ? undefined : { catalogError: null }) });
  const task = (async () => {
    try {
      const resp = await invoke<SourceHubCatalogResponse>("source_hub_catalog", { force });
      const items = Array.isArray(resp?.items) ? resp.items : [];
      setState({
        items,
        catalogLoading: false,
        catalogError: null,
        catalogLoadedAt: Date.now(),
      });
    } catch (err) {
      setState({
        catalogLoading: false,
        catalogError: silent ? state.catalogError : formatUserError(err, N_("ext.sourceHubLoadFailed")),
      });
    } finally {
      catalogInflight = null;
    }
  })();
  catalogInflight = task;
  return task;
}

export async function refreshSourceHubStatus(): Promise<void> {
  if (statusInflight) return statusInflight;
  setState({ statusLoading: true });
  const task = (async () => {
    try {
      const status = await invoke<SourceHubStatus>("source_hub_status");
      setState({ status, statusLoading: false, authError: null });
    } catch {
      setState({ statusLoading: false });
    } finally {
      statusInflight = null;
    }
  })();
  statusInflight = task;
  return task;
}

export async function loginSourceHub(apiKey: string): Promise<boolean> {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    setState({ authError: tr("ext.sourceHubKeyEmpty") });
    return false;
  }
  setState({ authBusy: true, authError: null });
  try {
    const status = await invoke<SourceHubStatus>("source_hub_login", { apiKey: trimmed });
    setState({ status, authBusy: false, authError: null, authPromptNeeded: false });
    showToast(
      tr("ext.sourceHubLoginSuccess", status.author?.nickname || status.author?.id || ""),
      "ok",
      ACTION_TOAST_SLOT,
    );
    return true;
  } catch (err) {
    setState({
      authBusy: false,
      authError: formatUserError(err, N_("ext.sourceHubLoginFailedFallback")),
    });
    return false;
  }
}

export async function logoutSourceHub(): Promise<void> {
  setState({ authBusy: true, authError: null });
  try {
    const status = await invoke<SourceHubStatus>("source_hub_logout");
    setState({ status, authBusy: false, authError: null });
    showToast(tr("ext.sourceHubLoggedOut"), "info", ACTION_TOAST_SLOT);
  } catch (err) {
    setState({
      authBusy: false,
      authError: formatUserError(err, N_("ext.sourceHubLogoutFailed")),
    });
  }
}

async function syncLocalSourcesState(): Promise<void> {
  try {
    const next = await api.sourceState();
    notifySourceChanged(next);
  } catch {
    // Non-fatal: SourceProvider will refresh on next check.
  }
}

export async function installOrUpdateHubSource(
  item: SourceHubItem,
  opts?: { activate?: boolean; isUpdate?: boolean; silentToast?: boolean },
): Promise<"installed" | "unlockRequired" | "authRequired" | "failed"> {
  const slug = item.slug;
  if (!slug || state.busySlugs[slug]) return "failed";
  setState({ busySlugs: { ...state.busySlugs, [slug]: true } });
  try {
    const outcome = await invoke<SourceHubInstallOutcome>("source_hub_install", {
      slug,
      activate: Boolean(opts?.activate),
    });
    if (outcome.status === "installed") {
      await syncLocalSourcesState();
      if (!opts?.silentToast) {
        const displayName = outcome.summary.name || item.name || slug;
        const msg = opts?.isUpdate
          ? tr("ext.sourceHubUpdatedOne", displayName, outcome.summary.version)
          : tr("ext.sourceHubInstalledOne", displayName, outcome.summary.version);
        showToast(msg, "ok", ACTION_TOAST_SLOT);
      }
      return "installed";
    }
    if (outcome.status === "unlockRequired") {
      if (!opts?.silentToast) {
        setState({
          unlockPrompt: {
            item,
            cost: outcome.cost,
            balance: outcome.balance,
            missingSlugs: outcome.missingSlugs,
            message: outcome.message,
            activate: Boolean(opts?.activate),
          },
        });
      }
      return "unlockRequired";
    }
    setState({ authPromptNeeded: true });
    if (!opts?.silentToast) {
      showToast(tr("ext.sourceHubLoginRequired"), "info", ACTION_TOAST_SLOT);
    }
    return "authRequired";
  } catch (err) {
    if (!opts?.silentToast) {
      showToast(formatUserError(err, N_("ext.sourceHubInstallFailed")), "info", ACTION_TOAST_SLOT);
    }
    return "failed";
  } finally {
    const nextBusy = { ...state.busySlugs };
    delete nextBusy[slug];
    setState({ busySlugs: nextBusy });
  }
}

export async function confirmUnlockAndInstall(): Promise<void> {
  const prompt = state.unlockPrompt;
  if (!prompt || state.unlockBusy) return;
  setState({ unlockBusy: true });
  try {
    const status = await invoke<SourceHubStatus>("source_hub_unlock", {
      slugs: prompt.missingSlugs,
    });
    setState({ status, unlockPrompt: null, unlockBusy: false });
    await installOrUpdateHubSource(prompt.item, { activate: prompt.activate });
  } catch (err) {
    setState({ unlockBusy: false });
    showToast(formatUserError(err, N_("ext.sourceHubUnlockFailedFallback")), "info", ACTION_TOAST_SLOT);
  }
}

export async function updateAllInstalledHubSources(
  targets: Array<{ item: SourceHubItem; installed: InstalledSourceSummary }>,
): Promise<void> {
  if (state.bulkUpdating || targets.length === 0) return;
  setState({
    bulkUpdating: true,
    bulkProgress: { done: 0, total: targets.length, currentName: targets[0].item.name || targets[0].item.slug },
  });

  let updated = 0;
  let needAuth = false;
  let needUnlock = 0;
  let failed = 0;

  try {
    for (let i = 0; i < targets.length; i += 1) {
      const { item } = targets[i];
      setState({
        bulkProgress: { done: i, total: targets.length, currentName: item.name || item.slug },
      });
      const res = await installOrUpdateHubSource(item, {
        activate: false,
        isUpdate: true,
        silentToast: true,
      });
      if (res === "installed") {
        updated += 1;
      } else if (res === "authRequired") {
        needAuth = true;
        break;
      } else if (res === "unlockRequired") {
        needUnlock += 1;
      } else {
        failed += 1;
      }
      setState({
        bulkProgress: { done: i + 1, total: targets.length, currentName: item.name || item.slug },
      });
    }
  } finally {
    setState({ bulkUpdating: false, bulkProgress: null });
  }

  if (updated > 0) {
    await syncLocalSourcesState();
  }

  if (needAuth) {
    setState({ authPromptNeeded: true });
    showToast(tr("ext.sourceHubLoginRequired"), "info", ACTION_TOAST_SLOT);
  } else if (failed === 0 && needUnlock === 0 && updated > 0) {
    showToast(tr("ext.sourceHubBulkUpdated", updated), "ok", ACTION_TOAST_SLOT);
  } else {
    showToast(
      tr("ext.sourceHubBulkSummary", updated, failed + needUnlock),
      updated > 0 ? "ok" : "info",
      ACTION_TOAST_SLOT,
    );
  }
}
