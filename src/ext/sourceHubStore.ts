import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { api, type InstalledSourceSummary } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import { N_, tr } from "../shared/i18n";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import { ACTION_TOAST_SLOT, showToast } from "../shared/model/store";

export const SOURCE_HUB_URL = "https://hub.zxsos.codes/";

const LOCAL_SAVED_KEY = "hghubx_ext_plaza_saved_v1";
const READ_INBOX_KEY_PREFIX = "hghubx_ext_plaza_read_v1:";

export type SourceHubAuthor = {
  id: string;
  nickname: string;
  createdAt?: number | null;
};

export type SourceHubSavedEntry = {
  slug: string;
  version: string;
  revision: number;
  at: number;
};

export type SourceHubFollowEntry = {
  id: string;
  nickname: string;
  at?: number | null;
};

export type SourceHubLibrary = {
  authorId: string;
  saved: SourceHubSavedEntry[];
  following: SourceHubFollowEntry[];
  excluded: string[];
  cart: string[];
};

export type SourceHubStatus = {
  authed: boolean;
  isAdmin: boolean;
  channelFrozen: boolean;
  telegramBound: boolean;
  telegramSuffix?: string | null;
  channelVerifiedAt?: number | null;
  points: number;
  checkinDays: number;
  checkinStreak: number;
  author: SourceHubAuthor | null;
  unlockedSlugs: string[];
  library?: SourceHubLibrary | null;
  hasSavedKey: boolean;
};

export type SourceHubCapabilities = {
  home?: boolean;
  search?: boolean;
  categories?: boolean;
  rankings?: boolean;
  authors?: boolean;
  posts?: boolean;
  account?: boolean;
  lines?: boolean;
  hls?: boolean;
  mp4?: boolean;
};

export type SourceHubCoowner = {
  authorId: string;
  nickname: string;
  joinedAt?: number | null;
};

export type SourceHubItem = {
  slug: string;
  baseManifestId?: string | null;
  groupId?: string | null;
  groupName?: string | null;
  isGroupPinned?: boolean;
  name: string;
  version: string;
  description: string;
  topics: string[];
  authorNote?: string | null;
  author?: string | null;
  authorId?: string | null;
  authorNickname?: string | null;
  coowners?: SourceHubCoowner[];
  networkMode?: string | null;
  origins: string[];
  capabilities: SourceHubCapabilities;
  signatureStatus?: string | null;
  signatureFingerprint?: string | null;
  rawBytes: number;
  originalRawBytes?: number;
  codeMinified?: boolean;
  importCount: number;
  likeCount: number;
  unavailableCount: number;
  commentCount: number;
  recentUnavailable7d?: number;
  recentLikes7d?: number;
  healthWarning: boolean;
  isFeatured: boolean;
  isAdult: boolean;
  updateCount: number;
  contentUpdatedAt?: number | null;
  createdAt?: number | null;
  updatedAt?: number | null;
};

export type SourceHubCatalogResponse = {
  items: SourceHubItem[];
};

export type SourceHubInboxItem = {
  id: string;
  kind: string;
  title: string;
  text?: string | null;
  slug?: string | null;
  announcement?: string | null;
  time: number;
};

export type SourceHubInboxResponse = {
  authorId: string;
  items: SourceHubInboxItem[];
};

export type SourceHubInstallOutcome =
  | { status: "installed"; summary: InstalledSourceSummary }
  | { status: "fetched"; payload: string }
  | {
    status: "unlockRequired";
    cost: number;
    balance: number;
    missingSlugs: string[];
    message: string;
  }
  | { status: "authRequired"; message: string };

export type SourceHubImportPromptState = {
  key: string;
  item: SourceHubItem;
  payload: string;
};

export type SourceHubUnlockPrompt = {
  item: SourceHubItem;
  cost: number;
  balance: number;
  missingSlugs: string[];
  message: string;
  activate: boolean;
  viaImportPrompt?: boolean;
};

export type SourceHubState = {
  open: boolean;
  items: SourceHubItem[];
  catalogLoading: boolean;
  catalogError: string | null;
  catalogLoadedAt: number;
  verifyRequired: boolean;
  verifying: boolean;
  status: SourceHubStatus | null;
  statusLoading: boolean;
  authBusy: boolean;
  authError: string | null;
  authPromptNeeded: boolean;
  localSaved: SourceHubSavedEntry[];
  libraryBusySlugs: Record<string, boolean>;
  inboxItems: SourceHubInboxItem[];
  inboxLoading: boolean;
  inboxError: string | null;
  readInboxKeys: string[];
  busySlugs: Record<string, boolean>;
  bulkUpdating: boolean;
  bulkProgress: { done: number; total: number; currentName: string } | null;
  unlockPrompt: SourceHubUnlockPrompt | null;
  unlockBusy: boolean;
  importPrompt: SourceHubImportPromptState | null;
};

function readLocalSaved(): SourceHubSavedEntry[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_SAVED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is SourceHubSavedEntry =>
        Boolean(e)
        && typeof e.slug === "string"
        && typeof e.version === "string"
        && Number.isFinite(e.revision)
        && Number.isFinite(e.at),
    );
  } catch {
    return [];
  }
}

function writeLocalSaved(saved: SourceHubSavedEntry[]): void {
  try {
    window.localStorage.setItem(LOCAL_SAVED_KEY, JSON.stringify(saved));
  } catch {
    // Ignore storage quota errors.
  }
}

function readInboxStorageKey(authorId?: string | null): string {
  return `${READ_INBOX_KEY_PREFIX}${authorId?.trim() || "guest"}`;
}

function loadReadInboxKeys(authorId?: string | null): string[] {
  try {
    const raw = window.localStorage.getItem(readInboxStorageKey(authorId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string").slice(-500);
  } catch {
    return [];
  }
}

function saveReadInboxKeys(authorId: string | null | undefined, keys: string[]): void {
  try {
    window.localStorage.setItem(
      readInboxStorageKey(authorId),
      JSON.stringify(keys.slice(-500)),
    );
  } catch {
    // Ignore storage quota errors.
  }
}

export function inboxMessageKey(item: Pick<SourceHubInboxItem, "kind" | "id" | "time">): string {
  return `${item.kind}:${item.id}:${item.time}`;
}

function isVerifyRequiredError(err: unknown): boolean {
  const raw = typeof err === "string"
    ? err
    : err instanceof Error
      ? err.message
      : String(err ?? "");
  return raw.includes("error.extSourceHubVerifyRequired");
}

let state: SourceHubState = {
  open: false,
  items: [],
  catalogLoading: false,
  catalogError: null,
  catalogLoadedAt: 0,
  verifyRequired: false,
  verifying: false,
  status: null,
  statusLoading: false,
  authBusy: false,
  authError: null,
  authPromptNeeded: false,
  localSaved: typeof window !== "undefined" ? readLocalSaved() : [],
  libraryBusySlugs: {},
  inboxItems: [],
  inboxLoading: false,
  inboxError: null,
  readInboxKeys: typeof window !== "undefined" ? loadReadInboxKeys(null) : [],
  busySlugs: {},
  bulkUpdating: false,
  bulkProgress: null,
  unlockPrompt: null,
  unlockBusy: false,
  importPrompt: null,
};

const listeners = new Set<() => void>();
let catalogInflight: Promise<void> | null = null;
let statusInflight: Promise<void> | null = null;
let inboxInflight: Promise<void> | null = null;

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

export function getEffectiveSavedEntries(hubState: SourceHubState): SourceHubSavedEntry[] {
  if (hubState.status?.authed && hubState.status.library) {
    return hubState.status.library.saved;
  }
  return hubState.localSaved;
}

export function hasSavedItemUpdate(saved: SourceHubSavedEntry, item: SourceHubItem): boolean {
  if ((item.updateCount || 0) > (saved.revision || 0)) return true;
  if (saved.version && item.version && saved.version !== item.version) {
    return isNewerVersion(item.version, saved.version);
  }
  return false;
}

export function buildDerivedInboxMessages(
  items: SourceHubItem[],
  savedEntries: SourceHubSavedEntry[],
  following: SourceHubFollowEntry[],
): SourceHubInboxItem[] {
  const out: SourceHubInboxItem[] = [];
  const bySlug = new Map(items.map((it) => [it.slug, it]));

  for (const entry of savedEntries) {
    const item = bySlug.get(entry.slug);
    if (!item || !hasSavedItemUpdate(entry, item)) continue;
    const time = item.contentUpdatedAt || item.updatedAt || entry.at || 0;
    out.push({
      id: `upd:${item.slug}:${item.updateCount}`,
      kind: "update",
      title: item.name || item.slug,
      text: tr("ext.sourceHubInboxSavedUpdatedText", entry.version || "?", item.version),
      slug: item.slug,
      announcement: null,
      time,
    });
  }

  if (following.length > 0) {
    const followMap = new Map(following.map((f) => [f.id, f]));
    for (const item of items) {
      const matchedNames: string[] = [];
      if (item.authorId && followMap.has(item.authorId)) {
        matchedNames.push(followMap.get(item.authorId)!.nickname || item.authorNickname || item.author || "");
      }
      for (const co of item.coowners ?? []) {
        if (followMap.has(co.authorId)) {
          const name = followMap.get(co.authorId)!.nickname || co.nickname;
          if (name && !matchedNames.includes(name)) matchedNames.push(name);
        }
      }
      if (matchedNames.length === 0) continue;
      const time = item.contentUpdatedAt || item.updatedAt || item.createdAt || 0;
      if (!time) continue;
      out.push({
        id: `follow:${item.slug}:${item.updateCount}`,
        kind: "follow",
        title: item.name || item.slug,
        text: item.updateCount > 0
          ? tr("ext.sourceHubInboxFollowUpdated", matchedNames.join(" / "), item.version)
          : tr("ext.sourceHubInboxFollowPublished", matchedNames.join(" / "), item.version),
        slug: item.slug,
        announcement: null,
        time,
      });
    }
  }

  return out;
}

/**
 * Open the Source Hub modal and refresh once on every open.
 * Never polls in the background or fetches on app startup.
 */
export function openSourceHub(): void {
  setState({ open: true, authPromptNeeded: false });
  void refreshSourceHubAll(false);
}

export function closeSourceHub(): void {
  setState({ open: false, unlockPrompt: null, importPrompt: null, authError: null });
}

export function dismissUnlockPrompt(): void {
  setState({ unlockPrompt: null });
}

export function dismissImportPrompt(): void {
  setState({ importPrompt: null });
}

export async function refreshSourceHubAll(force = false): Promise<void> {
  await Promise.all([
    refreshSourceHubCatalog(force),
    refreshSourceHubStatus().then(async () => {
      if (state.status?.authed) {
        await refreshSourceHubInbox();
      }
    }),
  ]);
}

export async function refreshSourceHubCatalog(force = false): Promise<void> {
  if (catalogInflight && !force) return catalogInflight;
  setState({ catalogLoading: true, catalogError: null });
  const task = (async () => {
    try {
      const resp = await invoke<SourceHubCatalogResponse>("source_hub_catalog", { force });
      const items = Array.isArray(resp?.items) ? resp.items : [];
      setState({
        items,
        catalogLoading: false,
        catalogError: null,
        verifyRequired: false,
        catalogLoadedAt: Date.now(),
      });
    } catch (err) {
      const needVerify = isVerifyRequiredError(err);
      setState({
        catalogLoading: false,
        verifyRequired: needVerify || state.verifyRequired,
        catalogError: formatUserError(err, N_("ext.sourceHubLoadFailed")),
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
      const authorId = status.authed ? status.author?.id ?? null : null;
      setState({
        status,
        statusLoading: false,
        authError: null,
        verifyRequired: false,
        readInboxKeys: loadReadInboxKeys(authorId),
        ...(!status.authed ? { inboxItems: [], inboxError: null } : undefined),
      });
    } catch (err) {
      const needVerify = isVerifyRequiredError(err);
      setState({
        statusLoading: false,
        ...(needVerify ? { verifyRequired: true } : undefined),
      });
    } finally {
      statusInflight = null;
    }
  })();
  statusInflight = task;
  return task;
}

export async function refreshSourceHubInbox(): Promise<void> {
  if (!state.status?.authed) {
    setState({ inboxItems: [], inboxLoading: false, inboxError: null });
    return;
  }
  if (inboxInflight) return inboxInflight;
  setState({ inboxLoading: true, inboxError: null });
  const task = (async () => {
    try {
      const resp = await invoke<SourceHubInboxResponse>("source_hub_inbox");
      setState({
        inboxItems: Array.isArray(resp?.items) ? resp.items : [],
        inboxLoading: false,
        inboxError: null,
      });
    } catch (err) {
      const needVerify = isVerifyRequiredError(err);
      setState({
        inboxLoading: false,
        verifyRequired: needVerify || state.verifyRequired,
        inboxError: formatUserError(err, N_("ext.sourceHubInboxLoadFailed")),
      });
    } finally {
      inboxInflight = null;
    }
  })();
  inboxInflight = task;
  return task;
}

export async function verifySourceHubSite(): Promise<boolean> {
  if (state.verifying) return false;
  setState({ verifying: true, authError: null });
  try {
    const status = await invoke<SourceHubStatus>("source_hub_verify");
    const authorId = status.authed ? status.author?.id ?? null : null;
    setState({
      status,
      verifying: false,
      verifyRequired: false,
      catalogError: null,
      readInboxKeys: loadReadInboxKeys(authorId),
    });
    showToast(tr("ext.sourceHubVerifySuccess"), "ok", ACTION_TOAST_SLOT);
    await refreshSourceHubAll(true);
    return true;
  } catch (err) {
    setState({ verifying: false });
    showToast(formatUserError(err, N_("ext.sourceHubVerifyFailed")), "info", ACTION_TOAST_SLOT);
    return false;
  }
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
    const authorId = status.authed ? status.author?.id ?? null : null;
    setState({
      status,
      authBusy: false,
      authError: null,
      authPromptNeeded: false,
      verifyRequired: false,
      readInboxKeys: loadReadInboxKeys(authorId),
    });
    showToast(
      tr("ext.sourceHubLoginSuccess", status.author?.nickname || status.author?.id || ""),
      "ok",
      ACTION_TOAST_SLOT,
    );
    void refreshSourceHubInbox();
    return true;
  } catch (err) {
    const needVerify = isVerifyRequiredError(err);
    setState({
      authBusy: false,
      verifyRequired: needVerify || state.verifyRequired,
      authError: formatUserError(err, N_("ext.sourceHubLoginFailedFallback")),
    });
    return false;
  }
}

export async function logoutSourceHub(): Promise<void> {
  setState({ authBusy: true, authError: null });
  try {
    const status = await invoke<SourceHubStatus>("source_hub_logout");
    setState({
      status,
      authBusy: false,
      authError: null,
      inboxItems: [],
      inboxError: null,
      readInboxKeys: loadReadInboxKeys(null),
    });
    showToast(tr("ext.sourceHubLoggedOut"), "info", ACTION_TOAST_SLOT);
  } catch (err) {
    setState({
      authBusy: false,
      authError: formatUserError(err, N_("ext.sourceHubLogoutFailed")),
    });
  }
}

export async function toggleSavedHubItem(item: SourceHubItem): Promise<void> {
  const slug = item.slug;
  if (!slug || state.libraryBusySlugs[slug]) return;

  const isAuthed = Boolean(state.status?.authed && state.status.author);
  const currentSaved = getEffectiveSavedEntries(state);
  const alreadySaved = currentSaved.some((e) => e.slug === slug);

  if (!isAuthed) {
    const nextSaved = alreadySaved
      ? currentSaved.filter((e) => e.slug !== slug)
      : [
        {
          slug,
          version: item.version,
          revision: item.updateCount ?? 0,
          at: item.contentUpdatedAt || item.updatedAt || Math.floor(Date.now() / 1000),
        },
        ...currentSaved.filter((e) => e.slug !== slug),
      ];
    writeLocalSaved(nextSaved);
    setState({ localSaved: nextSaved });
    showToast(
      alreadySaved ? tr("ext.sourceHubUnsavedToast") : tr("ext.sourceHubSavedToast"),
      "ok",
      ACTION_TOAST_SLOT,
    );
    return;
  }

  setState({ libraryBusySlugs: { ...state.libraryBusySlugs, [slug]: true } });
  try {
    const library = await invoke<SourceHubLibrary>("source_hub_library_patch", {
      action: alreadySaved ? "remove" : "add",
      slugs: [slug],
    });
    if (state.status) {
      setState({ status: { ...state.status, library } });
    }
    showToast(
      alreadySaved ? tr("ext.sourceHubUnsavedToast") : tr("ext.sourceHubSavedToast"),
      "ok",
      ACTION_TOAST_SLOT,
    );
  } catch (err) {
    if (isVerifyRequiredError(err)) {
      setState({ verifyRequired: true });
    }
    showToast(formatUserError(err, N_("ext.sourceHubLibraryFailed")), "info", ACTION_TOAST_SLOT);
  } finally {
    const nextBusy = { ...state.libraryBusySlugs };
    delete nextBusy[slug];
    setState({ libraryBusySlugs: nextBusy });
  }
}

export async function markSavedUpdatesSeen(itemsToMark: SourceHubItem[]): Promise<void> {
  if (itemsToMark.length === 0) return;
  const isAuthed = Boolean(state.status?.authed && state.status.author);
  if (!isAuthed) {
    const bySlug = new Map(itemsToMark.map((it) => [it.slug, it]));
    const nextSaved = state.localSaved.map((entry) => {
      const it = bySlug.get(entry.slug);
      if (!it) return entry;
      return {
        ...entry,
        version: it.version,
        revision: it.updateCount ?? 0,
        at: it.contentUpdatedAt || it.updatedAt || entry.at,
      };
    });
    writeLocalSaved(nextSaved);
    setState({ localSaved: nextSaved });
    return;
  }
  try {
    const library = await invoke<SourceHubLibrary>("source_hub_library_patch", {
      action: "seen",
      items: itemsToMark.map((it) => ({ slug: it.slug, revision: it.updateCount ?? 0 })),
    });
    if (state.status) {
      setState({ status: { ...state.status, library } });
    }
  } catch (err) {
    showToast(formatUserError(err, N_("ext.sourceHubLibraryFailed")), "info", ACTION_TOAST_SLOT);
  }
}

export function markInboxItemsRead(itemsToMark: SourceHubInboxItem[]): void {
  if (itemsToMark.length === 0) return;
  const authorId = state.status?.authed ? state.status.author?.id ?? null : null;
  const merged = new Set(state.readInboxKeys);
  for (const item of itemsToMark) {
    merged.add(inboxMessageKey(item));
  }
  const arr = [...merged].slice(-500);
  saveReadInboxKeys(authorId, arr);
  setState({ readInboxKeys: arr });
}

export async function syncLocalSourcesState(): Promise<void> {
  try {
    const next = await api.sourceState();
    notifySourceChanged(next);
  } catch {
    // Non-fatal: SourceProvider will refresh on next check.
  }
}

/**
 * Fetch a hub package (handling hub auth, 402 points unlock, and CF verify) and hand the
 * downloaded payload directly to upstream's `SourceImportPrompt` so preview, overwrite/upgrade
 * semantics, and multi-group assignment stay 100% unified with upstream.
 */
export async function openHubSourceImport(item: SourceHubItem): Promise<void> {
  const slug = item.slug;
  if (!slug || state.busySlugs[slug]) return;
  setState({ busySlugs: { ...state.busySlugs, [slug]: true } });
  try {
    const outcome = await invoke<SourceHubInstallOutcome>("source_hub_install", {
      slug,
      activate: false,
      fetchOnly: true,
    });
    if (outcome.status === "fetched") {
      setState({
        importPrompt: {
          key: `${slug}:${Date.now()}`,
          item,
          payload: outcome.payload,
        },
      });
      return;
    }
    if (outcome.status === "unlockRequired") {
      setState({
        unlockPrompt: {
          item,
          cost: outcome.cost,
          balance: outcome.balance,
          missingSlugs: outcome.missingSlugs,
          message: outcome.message,
          activate: false,
          viaImportPrompt: true,
        },
      });
      return;
    }
    if (outcome.status === "authRequired") {
      setState({ authPromptNeeded: true });
      showToast(tr("ext.sourceHubLoginRequired"), "info", ACTION_TOAST_SLOT);
    }
  } catch (err) {
    if (isVerifyRequiredError(err)) {
      setState({ verifyRequired: true });
    }
    showToast(formatUserError(err, N_("ext.sourceHubInstallFailed")), "info", ACTION_TOAST_SLOT);
  } finally {
    const nextBusy = { ...state.busySlugs };
    delete nextBusy[slug];
    setState({ busySlugs: nextBusy });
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
      fetchOnly: false,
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
    if (outcome.status === "authRequired") {
      setState({ authPromptNeeded: true });
      if (!opts?.silentToast) {
        showToast(tr("ext.sourceHubLoginRequired"), "info", ACTION_TOAST_SLOT);
      }
      return "authRequired";
    }
    return "failed";
  } catch (err) {
    if (isVerifyRequiredError(err)) {
      setState({ verifyRequired: true });
    }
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
    if (prompt.viaImportPrompt) {
      await openHubSourceImport(prompt.item);
    } else {
      await installOrUpdateHubSource(prompt.item, { activate: prompt.activate });
    }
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
