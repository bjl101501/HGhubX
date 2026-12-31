import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../shared/api/api";
import { tr } from "../shared/i18n";
import { useSourceState } from "../shared/model/store";
import { Button } from "../shared/ui/ios/controls";
import { DialogHeader, Modal } from "../shared/ui/ui";
import { ICheck, IClose, IGlobe, IInfo, IRefresh, ISearch } from "../shared/ui/icons";
import { IBell, IBookmark, IFilter, IShieldCheck, ISourceHub } from "./icons";
import {
  buildDerivedInboxMessages,
  closeSourceHub,
  confirmUnlockAndInstall,
  dismissImportPrompt,
  dismissUnlockPrompt,
  getEffectiveSavedEntries,
  hasSavedItemUpdate,
  inboxMessageKey,
  loginSourceHub,
  logoutSourceHub,
  markInboxItemsRead,
  markSavedUpdatesSeen,
  matchHubItemsWithInstalled,
  openHubSourceImport,
  refreshSourceHubAll,
  refreshSourceHubInbox,
  SOURCE_HUB_URL,
  syncLocalSourcesState,
  toggleSavedHubItem,
  updateAllInstalledHubSources,
  useSourceHubState,
  verifySourceHubSite,
  type SourceHubInboxItem,
  type SourceHubItem,
} from "./sourceHubStore";

const SourceImportPrompt = lazy(() => import("../app/SourceImportPrompt"));

type ShelfTab = "all" | "updatable" | "installed" | "saved" | "unlocked";
type SavedSubTab = "all" | "updates";
type SortMode = "updated" | "likes" | "imports" | "newest";
type FilterMode = "include" | "exclude";
type UnlockFilter = "all" | "unlocked" | "locked";
type AttrFilterKey =
  | "featured"
  | "adult"
  | "browser"
  | "self_signed"
  | "posts"
  | "account"
  | "lines"
  | "warning";
type InboxCategory = "all" | "interact" | "updates" | "follow" | "requests" | "collab" | "system";

function formatShortDate(unixSecs?: number | null): string {
  if (!unixSecs || !Number.isFinite(unixSecs) || unixSecs <= 0) return "";
  const ms = unixSecs > 10_000_000_000 ? unixSecs : unixSecs * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDateTime(unixSecs?: number | null): string {
  if (!unixSecs || !Number.isFinite(unixSecs) || unixSecs <= 0) return "";
  const ms = unixSecs > 10_000_000_000 ? unixSecs : unixSecs * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${m}-${day} ${hh}:${mm}`;
}

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n >= 10000) return `${(n / 10000).toFixed(1)}w`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function matchesAttribute(item: SourceHubItem, key: AttrFilterKey): boolean {
  switch (key) {
    case "featured":
      return Boolean(item.isFeatured || item.likeCount >= 20);
    case "adult":
      return Boolean(item.isAdult);
    case "browser":
      return item.networkMode === "browser";
    case "self_signed":
      return item.signatureStatus === "self_signed";
    case "posts":
      return Boolean(item.capabilities?.posts);
    case "account":
      return Boolean(item.capabilities?.account);
    case "lines":
      return Boolean(item.capabilities?.lines);
    case "warning":
      return Boolean(item.healthWarning);
  }
}

function inboxCategoryOf(kind: string): Exclude<InboxCategory, "all"> {
  switch (kind) {
    case "comment":
    case "reply":
    case "feedback":
      return "interact";
    case "update":
      return "updates";
    case "follow":
      return "follow";
    case "candidate":
    case "accepted":
      return "requests";
    case "invite":
      return "collab";
    default:
      return "system";
  }
}

function inboxKindLabel(kind: string): string {
  switch (kind) {
    case "comment": return tr("ext.sourceHubInboxKindComment");
    case "reply": return tr("ext.sourceHubInboxKindReply");
    case "feedback": return tr("ext.sourceHubInboxKindFeedback");
    case "announcement": return tr("ext.sourceHubInboxKindAnnouncement");
    case "candidate": return tr("ext.sourceHubInboxKindCandidate");
    case "accepted": return tr("ext.sourceHubInboxKindAccepted");
    case "invite": return tr("ext.sourceHubInboxKindInvite");
    case "note": return tr("ext.sourceHubInboxKindNote");
    case "update": return tr("ext.sourceHubInboxKindUpdate");
    case "follow": return tr("ext.sourceHubInboxKindFollow");
    default: return tr("ext.sourceHubInboxKindSystem");
  }
}

function attrLabel(key: AttrFilterKey): string {
  switch (key) {
    case "featured": return tr("ext.sourceHubAttrFeatured");
    case "adult": return tr("ext.sourceHubAttrAdult");
    case "browser": return tr("ext.sourceHubAttrBrowser");
    case "self_signed": return tr("ext.sourceHubAttrSelfSigned");
    case "posts": return tr("ext.sourceHubAttrPosts");
    case "account": return tr("ext.sourceHubAttrAccount");
    case "lines": return tr("ext.sourceHubAttrLines");
    case "warning": return tr("ext.sourceHubAttrWarning");
  }
}

function inboxCategoryLabel(cat: InboxCategory): string {
  switch (cat) {
    case "all": return tr("ext.sourceHubInboxCatAll");
    case "interact": return tr("ext.sourceHubInboxCatInteract");
    case "updates": return tr("ext.sourceHubInboxCatUpdates");
    case "follow": return tr("ext.sourceHubInboxCatFollow");
    case "requests": return tr("ext.sourceHubInboxCatRequests");
    case "collab": return tr("ext.sourceHubInboxCatCollab");
    case "system": return tr("ext.sourceHubInboxCatSystem");
  }
}

const ATTR_FILTER_KEYS: AttrFilterKey[] = [
  "featured",
  "adult",
  "browser",
  "self_signed",
  "posts",
  "account",
  "lines",
  "warning",
];

const INBOX_CATEGORIES: Array<Exclude<InboxCategory, "all">> = [
  "interact",
  "updates",
  "follow",
  "requests",
  "collab",
  "system",
];

export function SourceHubModal() {
  const hub = useSourceHubState();
  const { sourceState } = useSourceState();
  const [shelf, setShelf] = useState<ShelfTab>("all");
  const [savedSubTab, setSavedSubTab] = useState<SavedSubTab>("all");
  const [sortMode, setSortMode] = useState<SortMode>("updated");
  const [query, setQuery] = useState("");
  const [filterPanelOpen, setFilterPanelOpen] = useState(false);
  const [filterMode, setFilterMode] = useState<FilterMode>("include");
  const [unlockFilter, setUnlockFilter] = useState<UnlockFilter>("all");
  const [includeAttrs, setIncludeAttrs] = useState<AttrFilterKey[]>([]);
  const [excludeAttrs, setExcludeAttrs] = useState<AttrFilterKey[]>([]);
  const [includeTopics, setIncludeTopics] = useState<string[]>([]);
  const [excludeTopics, setExcludeTopics] = useState<string[]>([]);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxCategory, setInboxCategory] = useState<InboxCategory>("all");
  const [inboxUnreadOnly, setInboxUnreadOnly] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const keyInputRef = useRef<HTMLInputElement | null>(null);

  const isAuthed = Boolean(hub.status?.authed && hub.status.author);

  const installedSources = useMemo(
    () => (sourceState && sourceState !== "unsupported" ? sourceState.sources : []),
    [sourceState],
  );

  const { bySlug, updatable, installedCount } = useMemo(
    () => matchHubItemsWithInstalled(hub.items, installedSources),
    [hub.items, installedSources],
  );

  const unlockedSet = useMemo(
    () => new Set(hub.status?.unlockedSlugs ?? []),
    [hub.status?.unlockedSlugs],
  );

  const savedEntries = useMemo(() => getEffectiveSavedEntries(hub), [hub]);
  const savedMap = useMemo(
    () => new Map(savedEntries.map((entry) => [entry.slug, entry])),
    [savedEntries],
  );

  const savedUpdatedItems = useMemo(() => {
    const out: SourceHubItem[] = [];
    for (const item of hub.items) {
      const saved = savedMap.get(item.slug);
      if (saved && hasSavedItemUpdate(saved, item)) {
        out.push(item);
      }
    }
    return out;
  }, [hub.items, savedMap]);

  const unlockedVisibleCount = useMemo(
    () => hub.items.filter((item) => unlockedSet.has(item.slug)).length,
    [hub.items, unlockedSet],
  );

  const lockedVisibleCount = Math.max(0, hub.items.length - unlockedVisibleCount);

  const allTopics = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of hub.items) {
      for (const topic of item.topics) {
        const clean = topic.trim();
        if (clean) counts.set(clean, (counts.get(clean) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 18);
  }, [hub.items]);

  const readSet = useMemo(() => new Set(hub.readInboxKeys), [hub.readInboxKeys]);

  const combinedInbox = useMemo(() => {
    const derived = buildDerivedInboxMessages(
      hub.items,
      savedEntries,
      hub.status?.library?.following ?? [],
    );
    const merged = [...derived, ...hub.inboxItems];
    const dedup = new Map<string, SourceHubInboxItem>();
    for (const msg of merged) {
      dedup.set(inboxMessageKey(msg), msg);
    }
    return [...dedup.values()].sort((a, b) => b.time - a.time);
  }, [hub.items, savedEntries, hub.status?.library?.following, hub.inboxItems]);

  const unreadInboxCount = useMemo(
    () => combinedInbox.filter((m) => !readSet.has(inboxMessageKey(m))).length,
    [combinedInbox, readSet],
  );

  const activeFilterCount =
    (unlockFilter !== "all" ? 1 : 0)
    + includeAttrs.length
    + excludeAttrs.length
    + includeTopics.length
    + excludeTopics.length;

  const clearAllFilters = () => {
    setUnlockFilter("all");
    setIncludeAttrs([]);
    setExcludeAttrs([]);
    setIncludeTopics([]);
    setExcludeTopics([]);
  };

  const toggleAttrFilter = (attr: AttrFilterKey) => {
    if (filterMode === "include") {
      setExcludeAttrs((prev) => prev.filter((k) => k !== attr));
      setIncludeAttrs((prev) => (prev.includes(attr) ? prev.filter((k) => k !== attr) : [...prev, attr]));
    } else {
      setIncludeAttrs((prev) => prev.filter((k) => k !== attr));
      setExcludeAttrs((prev) => (prev.includes(attr) ? prev.filter((k) => k !== attr) : [...prev, attr]));
    }
  };

  const toggleTopicFilter = (topic: string) => {
    if (filterMode === "include") {
      setExcludeTopics((prev) => prev.filter((t) => t !== topic));
      setIncludeTopics((prev) => (prev.includes(topic) ? prev.filter((t) => t !== topic) : [...prev, topic]));
    } else {
      setIncludeTopics((prev) => prev.filter((t) => t !== topic));
      setExcludeTopics((prev) => (prev.includes(topic) ? prev.filter((t) => t !== topic) : [...prev, topic]));
    }
  };

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out = hub.items.filter((item) => {
      const match = bySlug.get(item.slug);
      if (shelf === "updatable" && !match?.updatable) return false;
      if (shelf === "installed" && !match?.installed) return false;
      if (shelf === "saved") {
        const entry = savedMap.get(item.slug);
        if (!entry) return false;
        if (savedSubTab === "updates" && !hasSavedItemUpdate(entry, item)) return false;
      }
      if (shelf === "unlocked" && !unlockedSet.has(item.slug)) return false;

      if (shelf !== "unlocked" && isAuthed) {
        if (unlockFilter === "unlocked" && !unlockedSet.has(item.slug)) return false;
        if (unlockFilter === "locked" && unlockedSet.has(item.slug)) return false;
      }

      for (const attr of includeAttrs) {
        if (!matchesAttribute(item, attr)) return false;
      }
      for (const attr of excludeAttrs) {
        if (matchesAttribute(item, attr)) return false;
      }
      for (const topic of includeTopics) {
        if (!item.topics.includes(topic)) return false;
      }
      for (const topic of excludeTopics) {
        if (item.topics.includes(topic)) return false;
      }

      if (!q) return true;
      const hay = [
        item.name,
        item.slug,
        item.baseManifestId ?? "",
        item.description,
        item.author ?? "",
        item.authorNickname ?? "",
        item.groupName ?? "",
        ...item.topics,
      ].join(" ").toLowerCase();
      return hay.includes(q);
    });

    out.sort((a, b) => {
      const ma = bySlug.get(a.slug);
      const mb = bySlug.get(b.slug);
      if (shelf === "all" && !q && activeFilterCount === 0) {
        if (Boolean(ma?.updatable) !== Boolean(mb?.updatable)) {
          return ma?.updatable ? -1 : 1;
        }
      }
      if (sortMode === "imports") {
        return (b.importCount - a.importCount) || (b.likeCount - a.likeCount);
      }
      if (sortMode === "likes") {
        return (b.likeCount - a.likeCount) || (b.importCount - a.importCount);
      }
      if (sortMode === "newest") {
        const ca = a.createdAt ?? 0;
        const cb = b.createdAt ?? 0;
        return (cb - ca) || (b.importCount - a.importCount);
      }
      const ta = a.contentUpdatedAt ?? a.updatedAt ?? 0;
      const tb = b.contentUpdatedAt ?? b.updatedAt ?? 0;
      return (tb - ta) || (b.importCount - a.importCount);
    });
    return out;
  }, [
    hub.items,
    bySlug,
    shelf,
    savedMap,
    savedSubTab,
    unlockedSet,
    isAuthed,
    unlockFilter,
    includeAttrs,
    excludeAttrs,
    includeTopics,
    excludeTopics,
    query,
    sortMode,
    activeFilterCount,
  ]);

  const availableInboxCategories = useMemo(
    () => INBOX_CATEGORIES.filter((cat) => combinedInbox.some((m) => inboxCategoryOf(m.kind) === cat)),
    [combinedInbox],
  );

  const effectiveInboxCat: InboxCategory = inboxCategory !== "all" && availableInboxCategories.includes(inboxCategory)
    ? inboxCategory
    : "all";

  const visibleInboxItems = useMemo(() => {
    const byCat = effectiveInboxCat === "all"
      ? combinedInbox
      : combinedInbox.filter((m) => inboxCategoryOf(m.kind) === effectiveInboxCat);
    return inboxUnreadOnly
      ? byCat.filter((m) => !readSet.has(inboxMessageKey(m)))
      : byCat;
  }, [combinedInbox, effectiveInboxCat, inboxUnreadOnly, readSet]);

  const unreadInCurrentInboxCat = useMemo(() => {
    const byCat = effectiveInboxCat === "all"
      ? combinedInbox
      : combinedInbox.filter((m) => inboxCategoryOf(m.kind) === effectiveInboxCat);
    return byCat.filter((m) => !readSet.has(inboxMessageKey(m)));
  }, [combinedInbox, effectiveInboxCat, readSet]);

  useEffect(() => {
    if (hub.authPromptNeeded && keyInputRef.current) {
      keyInputRef.current.focus();
    }
  }, [hub.authPromptNeeded]);

  useEffect(() => {
    if (!isAuthed && shelf === "unlocked") {
      setShelf("all");
    }
  }, [isAuthed, shelf]);

  if (!hub.open) return null;

  const handleLoginSubmit = async () => {
    const ok = await loginSourceHub(keyInput);
    if (ok) {
      setKeyInput("");
    }
  };

  const handleVisitInboxItem = (msg: SourceHubInboxItem) => {
    markInboxItemsRead([msg]);
    if (msg.slug) {
      const target = hub.items.find((it) => it.slug === msg.slug);
      setInboxOpen(false);
      setShelf("all");
      clearAllFilters();
      setQuery(target?.name || msg.slug);
    }
  };

  const renderAction = (item: SourceHubItem) => {
    const match = bySlug.get(item.slug);
    const busy = Boolean(hub.busySlugs[item.slug]) || hub.bulkUpdating;
    if (match?.updatable) {
      return (
        <Button
          type="button"
          className="ext-hub-action-btn is-update pressable"
          disabled={busy}
          onClick={() => {
            void openHubSourceImport(item);
          }}
        >
          {busy ? tr("ext.sourceHubUpdating") : tr("ext.sourceHubUpdateOne")}
        </Button>
      );
    }
    if (match?.installed) {
      return (
        <Button
          type="button"
          className="ext-hub-installed-pill is-interactive pressable"
          title={tr("source.previewActionReimport")}
          aria-label={`${tr("ext.sourceHubUpToDate")} · ${tr("source.previewActionReimport")}`}
          disabled={busy}
          onClick={() => {
            void openHubSourceImport(item);
          }}
        >
          <ICheck size={13} />
          <span>{busy ? tr("ext.sourceHubUpdating") : tr("ext.sourceHubUpToDate")}</span>
        </Button>
      );
    }
    return (
      <Button
        type="button"
        className="ext-hub-action-btn is-install pressable"
        disabled={busy}
        onClick={() => {
          void openHubSourceImport(item);
        }}
      >
        {busy ? tr("ext.sourceHubInstalling") : tr("ext.sourceHubInstall")}
      </Button>
    );
  };

  return (
    <>
      <Modal
        open={hub.open}
        onClose={closeSourceHub}
        width={1120}
        label={tr("ext.sourceHubTitle")}
      >
        <div className="ext-hub-modal">
          <DialogHeader
            title={tr("ext.sourceHubTitle")}
            onClose={closeSourceHub}
            leading={
              <span className="ext-hub-title-icon" aria-hidden="true">
                <ISourceHub size={18} strokeWidth={1.8} />
              </span>
            }
            actions={
              <div className="ext-hub-header-tools">
                <Button
                  type="button"
                  className={`ext-hub-header-pill pressable ${inboxOpen ? "is-active" : ""}`}
                  aria-pressed={inboxOpen}
                  aria-label={tr("ext.sourceHubInboxTitle")}
                  onClick={() => {
                    const next = !inboxOpen;
                    setInboxOpen(next);
                    if (next && isAuthed) {
                      void refreshSourceHubInbox();
                    }
                  }}
                >
                  <IBell size={14} />
                  <span>{tr("ext.sourceHubInboxTitle")}</span>
                  {unreadInboxCount > 0 && (
                    <span className="ext-hub-pill-badge">{unreadInboxCount > 99 ? "99+" : unreadInboxCount}</span>
                  )}
                </Button>
                <Button
                  type="button"
                  className={`ext-hub-icon-btn pressable ${hub.verifyRequired ? "is-attention" : ""}`}
                  aria-label={tr("ext.sourceHubVerifyBtn")}
                  title={tr("ext.sourceHubVerifyBtn")}
                  disabled={hub.verifying || hub.bulkUpdating}
                  onClick={() => {
                    void verifySourceHubSite();
                  }}
                >
                  <IShieldCheck size={15} />
                </Button>
                <Button
                  type="button"
                  className="ext-hub-icon-btn pressable"
                  aria-label={tr("ext.sourceHubRefresh")}
                  title={tr("ext.sourceHubRefresh")}
                  disabled={hub.catalogLoading || hub.bulkUpdating}
                  onClick={() => {
                    void refreshSourceHubAll(true);
                  }}
                >
                  <IRefresh size={15} className={hub.catalogLoading ? "animate-spin" : ""} />
                </Button>
                <Button
                  type="button"
                  className="ext-hub-icon-btn pressable"
                  aria-label={tr("ext.sourceHubOpenWeb")}
                  title={tr("ext.sourceHubOpenWeb")}
                  onClick={() => {
                    void api.openUrl(SOURCE_HUB_URL).catch(() => {});
                  }}
                >
                  <IGlobe size={15} />
                </Button>
              </div>
            }
          />

          <div className={`ext-hub-auth-bar ${hub.authPromptNeeded ? "is-highlight" : ""}`}>
            {isAuthed && hub.status?.author ? (
              <>
                <div className="ext-hub-auth-info">
                  <span className="ext-hub-auth-dot" aria-hidden="true" />
                  <strong className="ext-hub-auth-name">
                    {hub.status.author.nickname || hub.status.author.id}
                  </strong>
                  <span className="ext-hub-auth-chip">
                    {tr("ext.sourceHubPoints", hub.status.points)}
                  </span>
                  <span className="ext-hub-auth-chip is-muted">
                    {tr("ext.sourceHubUnlockedCount", hub.status.unlockedSlugs.length)}
                  </span>
                  {savedEntries.length > 0 && (
                    <span className="ext-hub-auth-chip is-muted">
                      {tr("ext.sourceHubSavedCount", savedEntries.length)}
                    </span>
                  )}
                </div>
                <div className="ext-hub-auth-actions">
                  <Button
                    type="button"
                    className="ext-dl-small-btn pressable"
                    disabled={hub.authBusy || hub.bulkUpdating}
                    onClick={() => {
                      void logoutSourceHub();
                    }}
                  >
                    {tr("ext.sourceHubLogout")}
                  </Button>
                </div>
              </>
            ) : (
              <form
                className="ext-hub-login-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleLoginSubmit();
                }}
              >
                <input
                  ref={keyInputRef}
                  type="password"
                  className="ext-hub-key-input"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  placeholder={tr("ext.sourceHubKeyPlaceholder")}
                  aria-label={tr("ext.sourceHubKeyPlaceholder")}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={hub.authBusy}
                />
                <Button
                  type="submit"
                  className="ext-dl-primary-btn pressable"
                  disabled={hub.authBusy || !keyInput.trim()}
                >
                  {hub.authBusy ? tr("ext.sourceHubLoggingIn") : tr("ext.sourceHubLogin")}
                </Button>
              </form>
            )}
            {hub.authError && (
              <p className="ext-hub-auth-error" role="alert">{hub.authError}</p>
            )}
          </div>

          {hub.verifyRequired && (
            <div className="ext-hub-verify-banner" role="alert">
              <div className="ext-hub-update-banner-copy">
                <strong>{tr("ext.sourceHubVerifyBannerTitle")}</strong>
                <span>{tr("ext.sourceHubVerifyBannerDesc")}</span>
              </div>
              <Button
                type="button"
                className="ext-hub-bulk-btn pressable"
                disabled={hub.verifying}
                onClick={() => {
                  void verifySourceHubSite();
                }}
              >
                {hub.verifying ? tr("ext.sourceHubVerifying") : tr("ext.sourceHubVerifyBtn")}
              </Button>
            </div>
          )}

          {inboxOpen ? (
            <div className="ext-hub-inbox-panel">
              <div className="ext-hub-inbox-bar">
                <div className="ext-hub-inbox-cats" role="group" aria-label={tr("ext.sourceHubInboxTitle")}>
                  {(["all", ...availableInboxCategories] as InboxCategory[]).map((cat) => {
                    const unread = cat === "all"
                      ? unreadInboxCount
                      : combinedInbox.filter(
                        (m) => inboxCategoryOf(m.kind) === cat && !readSet.has(inboxMessageKey(m)),
                      ).length;
                    return (
                      <Button
                        key={cat}
                        type="button"
                        className={`ext-hub-topic-pill ${effectiveInboxCat === cat ? "is-active" : ""}`}
                        aria-pressed={effectiveInboxCat === cat}
                        onClick={() => setInboxCategory(cat)}
                      >
                        <span>{inboxCategoryLabel(cat)}</span>
                        {unread > 0 && <span className="ext-hub-pill-mini">{unread}</span>}
                      </Button>
                    );
                  })}
                </div>
                <div className="ext-hub-inbox-tools">
                  <Button
                    type="button"
                    className={`ext-hub-topic-pill ${inboxUnreadOnly ? "is-active" : ""}`}
                    aria-pressed={inboxUnreadOnly}
                    onClick={() => setInboxUnreadOnly((v) => !v)}
                  >
                    {tr("ext.sourceHubInboxUnreadCount", unreadInCurrentInboxCat.length)}
                  </Button>
                  <Button
                    type="button"
                    className="ext-dl-small-btn pressable"
                    disabled={unreadInCurrentInboxCat.length === 0 || hub.inboxLoading}
                    onClick={() => markInboxItemsRead(unreadInCurrentInboxCat)}
                  >
                    {effectiveInboxCat === "all"
                      ? tr("ext.sourceHubInboxMarkAllRead")
                      : tr("ext.sourceHubInboxMarkCatRead")}
                  </Button>
                  <Button
                    type="button"
                    className="ext-dl-small-btn pressable"
                    onClick={() => setInboxOpen(false)}
                  >
                    {tr("ext.sourceHubInboxBack")}
                  </Button>
                </div>
              </div>

              <div className="ext-hub-body">
                {!isAuthed && (
                  <div className="ext-hub-shelf-bar">
                    <span>{tr("ext.sourceHubInboxLoginHint")}</span>
                  </div>
                )}
                {hub.inboxError && (
                  <p className="ext-hub-auth-error mb-2" role="alert">{hub.inboxError}</p>
                )}
                {hub.inboxLoading && combinedInbox.length === 0 ? (
                  <div className="ext-hub-empty">
                    <p>{tr("network.loading")}</p>
                  </div>
                ) : visibleInboxItems.length === 0 ? (
                  <div className="ext-hub-empty">
                    <p>{inboxUnreadOnly ? tr("ext.sourceHubInboxNoUnread") : tr("ext.sourceHubInboxEmpty")}</p>
                  </div>
                ) : (
                  <div className="ext-hub-inbox-list">
                    {visibleInboxItems.map((msg) => {
                      const unread = !readSet.has(inboxMessageKey(msg));
                      return (
                        <button
                          key={inboxMessageKey(msg)}
                          type="button"
                          className={`ext-hub-inbox-item ${unread ? "is-unread" : ""}`}
                          onClick={() => handleVisitInboxItem(msg)}
                        >
                          <div className="ext-hub-inbox-meta">
                            <span className="ext-hub-inbox-kind">
                              {unread && <span className="ext-hub-unread-dot" aria-hidden="true" />}
                              <span>{inboxKindLabel(msg.kind)}</span>
                            </span>
                            <span className="ext-hub-inbox-time">{formatDateTime(msg.time)}</span>
                          </div>
                          <strong className="ext-hub-inbox-title">{msg.title}</strong>
                          {msg.text && <span className="ext-hub-inbox-text">{msg.text}</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              {updatable.length > 0 && (
                <div className="ext-hub-update-banner">
                  <div className="ext-hub-update-banner-copy">
                    <strong>{tr("ext.sourceHubUpdatesFound", updatable.length)}</strong>
                    {hub.bulkProgress ? (
                      <span>
                        {tr(
                          "ext.sourceHubBulkProgress",
                          hub.bulkProgress.done,
                          hub.bulkProgress.total,
                          hub.bulkProgress.currentName,
                        )}
                      </span>
                    ) : (
                      <span>
                        {updatable.slice(0, 3).map((u) => `${u.item.name} v${u.installed.version} → v${u.item.version}`).join(" · ")}
                        {updatable.length > 3 ? ` +${updatable.length - 3}` : ""}
                      </span>
                    )}
                  </div>
                  <Button
                    type="button"
                    className="ext-hub-bulk-btn pressable"
                    disabled={hub.bulkUpdating}
                    onClick={() => {
                      void updateAllInstalledHubSources(updatable);
                    }}
                  >
                    {hub.bulkUpdating ? tr("ext.sourceHubUpdating") : tr("ext.sourceHubUpdateAll")}
                  </Button>
                </div>
              )}

              <div className="ext-hub-toolbar">
                <div className="ext-hub-tabs" role="tablist" aria-label={tr("ext.sourceHubTitle")}>
                  <Button
                    type="button"
                    role="tab"
                    aria-selected={shelf === "all"}
                    className={`ext-hub-tab ${shelf === "all" ? "is-active" : ""}`}
                    onClick={() => setShelf("all")}
                  >
                    {tr("ext.sourceHubTabAll", hub.items.length)}
                  </Button>
                  <Button
                    type="button"
                    role="tab"
                    aria-selected={shelf === "updatable"}
                    className={`ext-hub-tab ${shelf === "updatable" ? "is-active" : ""}`}
                    onClick={() => setShelf("updatable")}
                  >
                    {tr("ext.sourceHubTabUpdatable", updatable.length)}
                  </Button>
                  <Button
                    type="button"
                    role="tab"
                    aria-selected={shelf === "installed"}
                    className={`ext-hub-tab ${shelf === "installed" ? "is-active" : ""}`}
                    onClick={() => setShelf("installed")}
                  >
                    {tr("ext.sourceHubTabInstalled", installedCount)}
                  </Button>
                  <Button
                    type="button"
                    role="tab"
                    aria-selected={shelf === "saved"}
                    className={`ext-hub-tab ${shelf === "saved" ? "is-active" : ""}`}
                    onClick={() => setShelf("saved")}
                  >
                    {tr("ext.sourceHubTabSaved", savedEntries.length)}
                  </Button>
                  {isAuthed && (
                    <Button
                      type="button"
                      role="tab"
                      aria-selected={shelf === "unlocked"}
                      className={`ext-hub-tab ${shelf === "unlocked" ? "is-active" : ""}`}
                      onClick={() => setShelf("unlocked")}
                    >
                      {tr("ext.sourceHubTabUnlocked", unlockedVisibleCount)}
                    </Button>
                  )}
                </div>

                <div className="ext-hub-controls">
                  <div className="ext-hub-search-wrap">
                    <ISearch size={14} className="ext-hub-search-icon" />
                    <input
                      type="text"
                      className="ext-hub-search-input"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder={tr("ext.sourceHubSearchPlaceholder")}
                      aria-label={tr("ext.sourceHubSearchPlaceholder")}
                    />
                    {query && (
                      <Button
                        type="button"
                        className="ext-hub-search-clear"
                        aria-label={tr("common.clear")}
                        onClick={() => setQuery("")}
                      >
                        <IClose size={12} />
                      </Button>
                    )}
                  </div>

                  <Button
                    type="button"
                    className={`ext-hub-filter-toggle pressable ${filterPanelOpen || activeFilterCount > 0 ? "is-active" : ""}`}
                    aria-expanded={filterPanelOpen}
                    onClick={() => setFilterPanelOpen((v) => !v)}
                  >
                    <IFilter size={13} />
                    <span>{tr("ext.sourceHubFilterBtn")}</span>
                    {activeFilterCount > 0 && (
                      <span className="ext-hub-pill-mini">{activeFilterCount}</span>
                    )}
                  </Button>

                  <select
                    className="ext-hub-sort-select"
                    aria-label={tr("ext.sourceHubSortLabel")}
                    value={sortMode}
                    onChange={(e) => setSortMode(e.target.value as SortMode)}
                  >
                    <option value="updated">{tr("ext.sourceHubSortUpdated")}</option>
                    <option value="likes">{tr("ext.sourceHubSortLikes")}</option>
                    <option value="imports">{tr("ext.sourceHubSortImports")}</option>
                    <option value="newest">{tr("ext.sourceHubSortNewest")}</option>
                  </select>
                </div>
              </div>

              {shelf === "saved" && (
                <div className="ext-hub-shelf-bar">
                  <div className="ext-hub-shelf-pills">
                    <Button
                      type="button"
                      className={`ext-hub-topic-pill ${savedSubTab === "all" ? "is-active" : ""}`}
                      aria-pressed={savedSubTab === "all"}
                      onClick={() => setSavedSubTab("all")}
                    >
                      {tr("ext.sourceHubSavedAll")}
                    </Button>
                    <Button
                      type="button"
                      className={`ext-hub-topic-pill ${savedSubTab === "updates" ? "is-active" : ""}`}
                      aria-pressed={savedSubTab === "updates"}
                      onClick={() => setSavedSubTab("updates")}
                    >
                      {tr("ext.sourceHubSavedUpdates", savedUpdatedItems.length)}
                    </Button>
                  </div>
                  {savedSubTab === "updates" && savedUpdatedItems.length > 0 && (
                    <Button
                      type="button"
                      className="ext-dl-small-btn pressable"
                      onClick={() => {
                        void markSavedUpdatesSeen(savedUpdatedItems);
                      }}
                    >
                      {tr("ext.sourceHubSavedMarkSeen", savedUpdatedItems.length)}
                    </Button>
                  )}
                </div>
              )}

              {shelf === "unlocked" && isAuthed && (
                <div className="ext-hub-shelf-bar">
                  <span>{tr("ext.sourceHubUnlockedInfo", unlockedVisibleCount)}</span>
                  <Button
                    type="button"
                    className="ext-dl-small-btn pressable"
                    onClick={() => setShelf("all")}
                  >
                    {tr("ext.sourceHubBrowseAll")}
                  </Button>
                </div>
              )}

              {filterPanelOpen && (
                <div className="ext-hub-filter-panel">
                  <div className="ext-hub-filter-head">
                    <div className="ext-hub-filter-mode" role="group" aria-label={tr("ext.sourceHubFilterMode")}>
                      <Button
                        type="button"
                        className={`ext-hub-topic-pill ${filterMode === "include" ? "is-active" : ""}`}
                        aria-pressed={filterMode === "include"}
                        onClick={() => setFilterMode("include")}
                      >
                        {tr("ext.sourceHubFilterInclude")}
                      </Button>
                      <Button
                        type="button"
                        className={`ext-hub-topic-pill ${filterMode === "exclude" ? "is-active is-exclude" : ""}`}
                        aria-pressed={filterMode === "exclude"}
                        onClick={() => setFilterMode("exclude")}
                      >
                        {tr("ext.sourceHubFilterExclude")}
                      </Button>
                    </div>
                    {activeFilterCount > 0 && (
                      <Button
                        type="button"
                        className="ext-dl-small-btn pressable"
                        onClick={clearAllFilters}
                      >
                        {tr("ext.sourceHubFilterClear")}
                      </Button>
                    )}
                  </div>

                  {isAuthed && shelf !== "unlocked" && (
                    <div className="ext-hub-filter-row">
                      <span className="ext-hub-filter-label">{tr("ext.sourceHubFilterUnlockStatus")}</span>
                      <div className="ext-hub-filter-pills">
                        <Button
                          type="button"
                          className={`ext-hub-topic-pill ${unlockFilter === "unlocked" ? "is-active" : ""}`}
                          aria-pressed={unlockFilter === "unlocked"}
                          onClick={() => setUnlockFilter((cur) => (cur === "unlocked" ? "all" : "unlocked"))}
                        >
                          {tr("ext.sourceHubFilterUnlockedCount", unlockedVisibleCount)}
                        </Button>
                        <Button
                          type="button"
                          className={`ext-hub-topic-pill ${unlockFilter === "locked" ? "is-active" : ""}`}
                          aria-pressed={unlockFilter === "locked"}
                          onClick={() => setUnlockFilter((cur) => (cur === "locked" ? "all" : "locked"))}
                        >
                          {tr("ext.sourceHubFilterLockedCount", lockedVisibleCount)}
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className="ext-hub-filter-row">
                    <span className="ext-hub-filter-label">{tr("ext.sourceHubFilterAttrs")}</span>
                    <div className="ext-hub-filter-pills">
                      {ATTR_FILTER_KEYS.map((key) => {
                        const isInc = includeAttrs.includes(key);
                        const isExc = excludeAttrs.includes(key);
                        return (
                          <Button
                            key={key}
                            type="button"
                            className={`ext-hub-topic-pill ${isInc ? "is-active" : ""} ${isExc ? "is-active is-exclude" : ""}`}
                            aria-pressed={isInc || isExc}
                            onClick={() => toggleAttrFilter(key)}
                          >
                            {isExc ? `− ${attrLabel(key)}` : attrLabel(key)}
                          </Button>
                        );
                      })}
                    </div>
                  </div>

                  {allTopics.length > 0 && (
                    <div className="ext-hub-filter-row">
                      <span className="ext-hub-filter-label">{tr("ext.sourceHubFilterTopics")}</span>
                      <div className="ext-hub-filter-pills">
                        {allTopics.map(([topic, count]) => {
                          const isInc = includeTopics.includes(topic);
                          const isExc = excludeTopics.includes(topic);
                          return (
                            <Button
                              key={topic}
                              type="button"
                              className={`ext-hub-topic-pill ${isInc ? "is-active" : ""} ${isExc ? "is-active is-exclude" : ""}`}
                              aria-pressed={isInc || isExc}
                              onClick={() => toggleTopicFilter(topic)}
                            >
                              {isExc ? `− ${topic}` : topic}
                              <span className="ext-hub-pill-count">{count}</span>
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {activeFilterCount > 0 && (
                <div className="ext-hub-applied-bar">
                  {unlockFilter !== "all" && (
                    <button
                      type="button"
                      className="ext-hub-applied-chip"
                      onClick={() => setUnlockFilter("all")}
                    >
                      <span>{unlockFilter === "unlocked" ? tr("ext.sourceHubUnlockedTag") : tr("ext.sourceHubLockedTag")}</span>
                      <IClose size={11} />
                    </button>
                  )}
                  {includeAttrs.map((attr) => (
                    <button
                      key={`inc-${attr}`}
                      type="button"
                      className="ext-hub-applied-chip"
                      onClick={() => setIncludeAttrs((prev) => prev.filter((k) => k !== attr))}
                    >
                      <span>{attrLabel(attr)}</span>
                      <IClose size={11} />
                    </button>
                  ))}
                  {excludeAttrs.map((attr) => (
                    <button
                      key={`exc-${attr}`}
                      type="button"
                      className="ext-hub-applied-chip is-exclude"
                      onClick={() => setExcludeAttrs((prev) => prev.filter((k) => k !== attr))}
                    >
                      <span>{tr("ext.sourceHubChipExclude", attrLabel(attr))}</span>
                      <IClose size={11} />
                    </button>
                  ))}
                  {includeTopics.map((topic) => (
                    <button
                      key={`inct-${topic}`}
                      type="button"
                      className="ext-hub-applied-chip"
                      onClick={() => setIncludeTopics((prev) => prev.filter((t) => t !== topic))}
                    >
                      <span>{topic}</span>
                      <IClose size={11} />
                    </button>
                  ))}
                  {excludeTopics.map((topic) => (
                    <button
                      key={`exct-${topic}`}
                      type="button"
                      className="ext-hub-applied-chip is-exclude"
                      onClick={() => setExcludeTopics((prev) => prev.filter((t) => t !== topic))}
                    >
                      <span>{tr("ext.sourceHubChipExclude", topic)}</span>
                      <IClose size={11} />
                    </button>
                  ))}
                </div>
              )}

              <div className="ext-hub-body">
                {hub.catalogError && hub.items.length === 0 ? (
                  <div className="ext-hub-empty">
                    <p className="ext-hub-empty-err">{hub.catalogError}</p>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        className="ext-dl-small-btn pressable"
                        onClick={() => {
                          void refreshSourceHubAll(true);
                        }}
                      >
                        {tr("common.retry")}
                      </Button>
                      <Button
                        type="button"
                        className="ext-dl-primary-btn pressable"
                        disabled={hub.verifying}
                        onClick={() => {
                          void verifySourceHubSite();
                        }}
                      >
                        {hub.verifying ? tr("ext.sourceHubVerifying") : tr("ext.sourceHubVerifyBtn")}
                      </Button>
                    </div>
                  </div>
                ) : hub.catalogLoading && hub.items.length === 0 ? (
                  <div className="ext-hub-empty">
                    <p>{tr("network.loading")}</p>
                  </div>
                ) : filteredItems.length === 0 ? (
                  <div className="ext-hub-empty">
                    <p>{tr("ext.sourceHubEmpty")}</p>
                  </div>
                ) : (
                  <div className="ext-hub-grid">
                    {filteredItems.map((item) => {
                      const match = bySlug.get(item.slug);
                      const authorLabel = item.authorNickname || item.author || "";
                      const updatedLabel = formatShortDate(item.contentUpdatedAt ?? item.updatedAt);
                      const unlocked = unlockedSet.has(item.slug);
                      const saved = savedMap.has(item.slug);
                      const savingBookmark = Boolean(hub.libraryBusySlugs[item.slug]);
                      return (
                        <article
                          key={item.slug}
                          className={`ext-hub-card ${match?.updatable ? "is-updatable" : ""}`}
                        >
                          <div className="ext-hub-card-head">
                            <div className="ext-hub-card-title-row">
                              <h3 className="ext-hub-card-name clamp-1" title={item.name}>
                                {item.name || item.slug}
                              </h3>
                              {(item.isFeatured || item.likeCount >= 20) && (
                                <span className="ext-hub-badge is-featured">{tr("ext.sourceHubFeatured")}</span>
                              )}
                              {item.isAdult && (
                                <span className="ext-hub-badge is-adult">18+</span>
                              )}
                              {item.healthWarning && (
                                <span
                                  className="ext-hub-badge is-warn"
                                  title={tr("ext.sourceHubHealthWarning")}
                                >
                                  <IInfo size={11} />
                                </span>
                              )}
                              <button
                                type="button"
                                className={`ext-hub-bookmark-btn ${saved ? "is-saved" : ""}`}
                                aria-label={saved ? tr("ext.sourceHubUnsave") : tr("ext.sourceHubSave")}
                                aria-pressed={saved}
                                title={saved ? tr("ext.sourceHubUnsave") : tr("ext.sourceHubSave")}
                                disabled={savingBookmark}
                                onClick={() => {
                                  void toggleSavedHubItem(item);
                                }}
                              >
                                <IBookmark size={14} filled={saved} />
                              </button>
                            </div>
                            <div className="ext-hub-version-row">
                              {match?.updatable && match.installed ? (
                                <span className="ext-hub-version is-upgrade">
                                  v{match.installed.version} → v{item.version}
                                </span>
                              ) : (
                                <span className="ext-hub-version">v{item.version}</span>
                              )}
                              {authorLabel && (
                                <span className="ext-hub-author clamp-1">{authorLabel}</span>
                              )}
                              {unlocked && (
                                <span className="ext-hub-badge is-unlocked">{tr("ext.sourceHubUnlockedTag")}</span>
                              )}
                              {item.networkMode === "browser" && (
                                <span className="ext-hub-badge is-muted">{tr("ext.sourceHubAttrBrowserShort")}</span>
                              )}
                            </div>
                          </div>

                          {item.description && (
                            <p className="ext-hub-card-desc clamp-2">{item.description}</p>
                          )}

                          {item.topics.length > 0 && (
                            <div className="ext-hub-card-tags">
                              {item.topics.slice(0, 4).map((tag) => (
                                <span key={tag} className="ext-hub-tag">{tag}</span>
                              ))}
                            </div>
                          )}

                          <div className="ext-hub-card-foot">
                            <div className="ext-hub-card-stats">
                              <span>{tr("ext.sourceHubImportsCount", formatCompactCount(item.importCount))}</span>
                              <span>{tr("ext.sourceHubLikesCount", formatCompactCount(item.likeCount))}</span>
                              {updatedLabel && <span>{updatedLabel}</span>}
                            </div>
                            {renderAction(item)}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </Modal>

      <Modal
        open={Boolean(hub.unlockPrompt)}
        onClose={() => {
          if (!hub.unlockBusy) dismissUnlockPrompt();
        }}
        width={420}
        label={tr("ext.sourceHubUnlockTitle")}
      >
        {hub.unlockPrompt && (
          <div className="ext-dl-confirm">
            <DialogHeader
              title={tr("ext.sourceHubUnlockTitle")}
              onClose={() => {
                if (!hub.unlockBusy) dismissUnlockPrompt();
              }}
            />
            <div className="ext-dl-confirm-body">
              <p className="ext-dl-confirm-desc">
                {tr(
                  "ext.sourceHubUnlockDesc",
                  hub.unlockPrompt.item.name || hub.unlockPrompt.item.slug,
                  hub.unlockPrompt.cost,
                  hub.unlockPrompt.balance,
                )}
              </p>
              {hub.unlockPrompt.balance < hub.unlockPrompt.cost && (
                <p className="ext-hub-auth-error" role="alert">
                  {tr("ext.sourceHubInsufficientPoints")}
                </p>
              )}
            </div>
            <div className="ext-dl-confirm-actions">
              <Button
                type="button"
                className="ext-dl-small-btn pressable"
                disabled={hub.unlockBusy}
                onClick={dismissUnlockPrompt}
              >
                {tr("common.cancel")}
              </Button>
              <Button
                type="button"
                className="ext-dl-primary-btn pressable"
                disabled={hub.unlockBusy || hub.unlockPrompt.balance < hub.unlockPrompt.cost}
                onClick={() => {
                  void confirmUnlockAndInstall();
                }}
              >
                {hub.unlockBusy ? tr("ext.sourceHubUnlocking") : tr("ext.sourceHubUnlockConfirm")}
              </Button>
            </div>
          </div>
        )}
      </Modal>
      {hub.importPrompt && (
        <Suspense fallback={null}>
          <SourceImportPrompt
            key={hub.importPrompt.key}
            input={hub.importPrompt.payload}
            onClose={dismissImportPrompt}
            onImported={() => {
              dismissImportPrompt();
              void syncLocalSourcesState();
            }}
          />
        </Suspense>
      )}
    </>
  );
}
