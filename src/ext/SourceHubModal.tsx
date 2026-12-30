import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../shared/api/api";
import { tr } from "../shared/i18n";
import { useSourceState } from "../shared/model/store";
import { Button } from "../shared/ui/ios/controls";
import { DialogHeader, Modal } from "../shared/ui/ui";
import { ICheck, IClose, IGlobe, IInfo, IRefresh, ISearch } from "../shared/ui/icons";
import { ISourceHub } from "./icons";
import {
  closeSourceHub,
  confirmUnlockAndInstall,
  dismissUnlockPrompt,
  installOrUpdateHubSource,
  loginSourceHub,
  logoutSourceHub,
  matchHubItemsWithInstalled,
  refreshSourceHubCatalog,
  refreshSourceHubStatus,
  SOURCE_HUB_URL,
  updateAllInstalledHubSources,
  useSourceHubState,
  type SourceHubItem,
} from "./sourceHubStore";

type FilterTab = "all" | "updatable" | "installed";
type SortMode = "updated" | "imports" | "likes";

function formatShortDate(iso?: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n >= 10000) return `${(n / 10000).toFixed(1)}w`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function SourceHubModal() {
  const hub = useSourceHubState();
  const { sourceState } = useSourceState();
  const [filterTab, setFilterTab] = useState<FilterTab>("all");
  const [sortMode, setSortMode] = useState<SortMode>("updated");
  const [query, setQuery] = useState("");
  const [selectedTopic, setSelectedTopic] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const keyInputRef = useRef<HTMLInputElement | null>(null);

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

  const topTopics = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of hub.items) {
      for (const topic of item.topics) {
        const clean = topic.trim();
        if (clean) counts.set(clean, (counts.get(clean) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([t]) => t);
  }, [hub.items]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out = hub.items.filter((item) => {
      const match = bySlug.get(item.slug);
      if (filterTab === "updatable" && !match?.updatable) return false;
      if (filterTab === "installed" && !match?.installed) return false;
      if (selectedTopic && !item.topics.includes(selectedTopic)) return false;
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
      if (filterTab === "all" && !q && !selectedTopic) {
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
      const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      return (tb - ta) || (b.importCount - a.importCount);
    });
    return out;
  }, [hub.items, bySlug, filterTab, selectedTopic, query, sortMode]);

  useEffect(() => {
    if (hub.authPromptNeeded && keyInputRef.current) {
      keyInputRef.current.focus();
    }
  }, [hub.authPromptNeeded]);

  if (!hub.open) return null;

  const isAuthed = Boolean(hub.status?.authed && hub.status.author);

  const handleLoginSubmit = async () => {
    const ok = await loginSourceHub(keyInput);
    if (ok) {
      setKeyInput("");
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
            void installOrUpdateHubSource(item, { activate: false, isUpdate: true });
          }}
        >
          {busy ? tr("ext.sourceHubUpdating") : tr("ext.sourceHubUpdateOne")}
        </Button>
      );
    }
    if (match?.installed) {
      return (
        <span className="ext-hub-installed-pill">
          <ICheck size={13} />
          <span>{tr("ext.sourceHubUpToDate")}</span>
        </span>
      );
    }
    return (
      <Button
        type="button"
        className="ext-hub-action-btn is-install pressable"
        disabled={busy}
        onClick={() => {
          void installOrUpdateHubSource(item, { activate: false, isUpdate: false });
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
        width={920}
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
                  className="ext-hub-icon-btn pressable"
                  aria-label={tr("ext.sourceHubRefresh")}
                  title={tr("ext.sourceHubRefresh")}
                  disabled={hub.catalogLoading || hub.bulkUpdating}
                  onClick={() => {
                    void refreshSourceHubCatalog(true);
                    void refreshSourceHubStatus();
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
                  {hub.status.unlockedSlugs.length > 0 && (
                    <span className="ext-hub-auth-chip is-muted">
                      {tr("ext.sourceHubUnlockedCount", hub.status.unlockedSlugs.length)}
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
                aria-selected={filterTab === "all"}
                className={`ext-hub-tab ${filterTab === "all" ? "is-active" : ""}`}
                onClick={() => setFilterTab("all")}
              >
                {tr("ext.sourceHubTabAll", hub.items.length)}
              </Button>
              <Button
                type="button"
                role="tab"
                aria-selected={filterTab === "updatable"}
                className={`ext-hub-tab ${filterTab === "updatable" ? "is-active" : ""}`}
                onClick={() => setFilterTab("updatable")}
              >
                {tr("ext.sourceHubTabUpdatable", updatable.length)}
              </Button>
              <Button
                type="button"
                role="tab"
                aria-selected={filterTab === "installed"}
                className={`ext-hub-tab ${filterTab === "installed" ? "is-active" : ""}`}
                onClick={() => setFilterTab("installed")}
              >
                {tr("ext.sourceHubTabInstalled", installedCount)}
              </Button>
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

              <select
                className="ext-hub-sort-select"
                aria-label={tr("ext.sourceHubSortLabel")}
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
              >
                <option value="updated">{tr("ext.sourceHubSortUpdated")}</option>
                <option value="imports">{tr("ext.sourceHubSortImports")}</option>
                <option value="likes">{tr("ext.sourceHubSortLikes")}</option>
              </select>
            </div>
          </div>

          {topTopics.length > 0 && (
            <div className="ext-hub-topics">
              <Button
                type="button"
                className={`ext-hub-topic-pill ${selectedTopic === "" ? "is-active" : ""}`}
                onClick={() => setSelectedTopic("")}
              >
                {tr("ext.sourceHubAllTopics")}
              </Button>
              {topTopics.map((topic) => (
                <Button
                  key={topic}
                  type="button"
                  className={`ext-hub-topic-pill ${selectedTopic === topic ? "is-active" : ""}`}
                  onClick={() => setSelectedTopic((cur) => (cur === topic ? "" : topic))}
                >
                  {topic}
                </Button>
              ))}
            </div>
          )}

          <div className="ext-hub-body">
            {hub.catalogError && hub.items.length === 0 ? (
              <div className="ext-hub-empty">
                <p className="ext-hub-empty-err">{hub.catalogError}</p>
                <Button
                  type="button"
                  className="ext-dl-small-btn pressable"
                  onClick={() => {
                    void refreshSourceHubCatalog(true);
                  }}
                >
                  {tr("common.retry")}
                </Button>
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
                  const updatedLabel = formatShortDate(item.updatedAt);
                  const unlocked = unlockedSet.has(item.slug);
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
                          {item.isFeatured && (
                            <span className="ext-hub-badge is-featured">{tr("ext.sourceHubFeatured")}</span>
                          )}
                          {item.healthWarning && (
                            <span
                              className="ext-hub-badge is-warn"
                              title={tr("ext.sourceHubHealthWarning")}
                            >
                              <IInfo size={11} />
                            </span>
                          )}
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
                          {unlocked && !match?.installed && (
                            <span className="ext-hub-badge is-unlocked">{tr("ext.sourceHubUnlockedTag")}</span>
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
    </>
  );
}
