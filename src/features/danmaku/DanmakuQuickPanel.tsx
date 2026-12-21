import { useEffect, useState } from "react";
import { api, isMobile } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import type { DanmakuAnimeOption, DanmakuEpisodeOption } from "../../shared/api/types";
import { tr } from "../../shared/i18n";
import { Button, Input, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IRefresh, ISearch } from "../../shared/ui/icons";
import { DialogHeader, Modal, Sheet, Toggle } from "../../shared/ui/ui";
import { DanmakuServerManagerModal, DanmakuStyleControls } from "./DanmakuSettings";
import { getEnabledDanmakuServers } from "./danmakuStore";
import type { DanmakuController } from "./useDanmakuSession";
import "./danmaku.css";

type Tab = "control" | "search" | "style";

export function DanmakuQuickPanel({
  open,
  onClose,
  controller,
  useSideDrawer = false,
}: {
  open: boolean;
  onClose: () => void;
  controller: DanmakuController;
  useSideDrawer?: boolean;
}) {
  const [tab, setTab] = useState<Tab>("control");
  const [managerOpen, setManagerOpen] = useState(false);
  const [keyword, setKeyword] = useState(controller.videoTitle);
  const [searching, setSearching] = useState(false);
  const [searchErr, setSearchErr] = useState("");
  const [results, setResults] = useState<DanmakuAnimeOption[]>([]);
  const [selectedAnime, setSelectedAnime] = useState<DanmakuAnimeOption | null>(null);
  const [episodesLoading, setEpisodesLoading] = useState(false);
  const [animeEpisodes, setAnimeEpisodes] = useState<DanmakuEpisodeOption[]>([]);
  const enabledServers = getEnabledDanmakuServers(controller.config);
  const [serverId, setServerId] = useState(enabledServers[0]?.id ?? "");

  useEffect(() => {
    if (!open) return;
    setKeyword(controller.videoTitle);
    if (!serverId && enabledServers[0]) setServerId(enabledServers[0].id);
  }, [open, controller.videoTitle, enabledServers, serverId]);

  const activeServer = enabledServers.find((s) => s.id === serverId) ?? enabledServers[0] ?? null;

  const runSearch = async () => {
    const kw = keyword.trim();
    if (!kw || !activeServer) return;
    setSearching(true);
    setSearchErr("");
    setSelectedAnime(null);
    setAnimeEpisodes([]);
    try {
      const list = await api.danmakuSearch({
        serverUrl: activeServer.url,
        token: activeServer.token || null,
        allowLocalHttp: activeServer.allowLocalHttp,
        keyword: kw,
      });
      setResults(list);
      if (!list.length) setSearchErr(tr("danmaku.searchEmpty"));
    } catch (e) {
      setSearchErr(formatUserError(e));
    } finally {
      setSearching(false);
    }
  };

  const selectAnime = async (anime: DanmakuAnimeOption) => {
    if (!activeServer) return;
    setSelectedAnime(anime);
    setEpisodesLoading(true);
    setSearchErr("");
    try {
      const eps = await api.danmakuBangumi({
        serverUrl: activeServer.url,
        token: activeServer.token || null,
        allowLocalHttp: activeServer.allowLocalHttp,
        animeId: anime.animeId,
      });
      setAnimeEpisodes(eps);
    } catch (e) {
      setSearchErr(formatUserError(e));
    } finally {
      setEpisodesLoading(false);
    }
  };

  const pickEpisode = (ep: DanmakuEpisodeOption) => {
    if (!activeServer || !selectedAnime) return;
    controller.bindEpisode(activeServer, selectedAnime.animeId, selectedAnime.animeTitle, animeEpisodes, ep);
    setTab("control");
  };

  const statusText = (() => {
    if (controller.status === "loading") return tr("danmaku.statusLoading");
    if (controller.status === "waiting") return tr("danmaku.statusWaiting");
    if (controller.status === "error") return controller.error ? formatUserError(controller.error) : tr("danmaku.testFailed");
    if (controller.status === "ready") {
      return tr("danmaku.statusLoaded", controller.filteredCount, controller.rawCount);
    }
    if (controller.status === "empty") return tr("danmaku.statusEmpty");
    return controller.hasConfiguredServers ? tr("danmaku.statusIdleSourceOff") : tr("danmaku.noServersShort");
  })();

  const body = (
    <div data-sheet-body="" className="hg-dm-sheet">
      <DialogHeader title={tr("danmaku.title")} onClose={onClose} />
      <div className="hg-dm-tabs">
        <SegmentedControl
          className="w-full"
          aria-label={tr("danmaku.title")}
          activeIndex={tab === "control" ? 0 : tab === "search" ? 1 : 2}
        >
          <Button type="button" aria-pressed={tab === "control"} onClick={() => setTab("control")}>
            {tr("danmaku.tabControl")}
          </Button>
          <Button type="button" aria-pressed={tab === "search"} onClick={() => setTab("search")}>
            {tr("danmaku.tabSearch")}
          </Button>
          <Button type="button" aria-pressed={tab === "style"} onClick={() => setTab("style")}>
            {tr("danmaku.tabStyle")}
          </Button>
        </SegmentedControl>
      </div>
      <div className="hg-dm-scroll">

      {tab === "control" && (
        <div className="flex flex-col gap-3">
          <Surface className="hg-dm-group">
            <div className="hg-dm-row">
              <span className="text-[14px] text-on">{tr("danmaku.showDanmaku")}</span>
              <Toggle desktop on={controller.enabled} onChange={controller.setVisible} label={tr("danmaku.showDanmaku")} />
            </div>
            <div className="hg-dm-row">
              <div className="flex-1 min-w-0">
                <div className="text-[13.5px] text-on">{tr("danmaku.autoLoadThisSource")}</div>
                <div className="text-[12px] text-mut">{tr("danmaku.autoLoadThisSourceDesc")}</div>
              </div>
              <Toggle
                desktop
                on={controller.autoLoadThisSource}
                onChange={controller.toggleAutoLoadThisSource}
                label={tr("danmaku.autoLoadThisSource")}
              />
            </div>
          </Surface>
          <Surface className="p-3 flex flex-col gap-2">
            <div className="text-[12.5px] text-mut">{statusText}</div>
            {controller.matchedTitle && (
              <div className="text-[13px] text-on truncate">
                {controller.matchedTitle}
                {controller.matchedEpisode ? ` · ${controller.matchedEpisode}` : ""}
              </div>
            )}
            <div className="hg-dm-action-grid" data-count={controller.matchedAnimeId ? 3 : 2}>
              <Button type="button" variant="secondary" className="hg-dm-action-btn" onClick={() => controller.reload(true)}>
                <IRefresh size={14} />
                <span className="truncate">{tr("danmaku.reload")}</span>
              </Button>
              {controller.matchedAnimeId && (
                <Button type="button" variant="secondary" className="hg-dm-action-btn" onClick={controller.clearBinding}>
                  <span className="truncate">{tr("danmaku.clearBinding")}</span>
                </Button>
              )}
              <Button type="button" variant="secondary" className="hg-dm-action-btn" onClick={() => setManagerOpen(true)}>
                <span className="truncate">{tr("danmaku.manageServers")}</span>
              </Button>
            </div>
          </Surface>
          <div className="hg-dm-field">
            <div className="flex items-center justify-between text-[13px]">
              <span className="text-on">{tr("danmaku.timeOffset")}</span>
              <span className="text-mut tabular-nums">
                {controller.offsetSec > 0 ? `+${controller.offsetSec}s` : `${controller.offsetSec}s`}
              </span>
            </div>
            <div className="hg-dm-offset-grid">
              {[-5, -0.5, 0, 0.5, 5].map((step) => (
                <Button
                  key={step}
                  type="button"
                  variant="secondary"
                  disabled={step === 0 && controller.offsetSec === 0}
                  className="hg-dm-offset-btn"
                  onClick={() => controller.setOffsetSec(step === 0 ? 0 : controller.offsetSec + step)}
                >
                  {step === 0 ? tr("danmaku.offsetReset") : step > 0 ? `+${step}s` : `${step}s`}
                </Button>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "search" && (
        <div className="flex flex-col gap-3">
          {!activeServer ? (
            <Surface className="p-4 flex flex-col items-center gap-3 text-center">
              <div className="text-[13px] text-mut">{tr("danmaku.noServersHint")}</div>
              <Button type="button" variant="primary" onClick={() => setManagerOpen(true)}>
                {tr("danmaku.manageServers")}
              </Button>
            </Surface>
          ) : (
            <>
              {enabledServers.length > 1 && (
                <div className="flex items-center gap-1.5 scroll-x pb-0.5" role="group" aria-label={tr("danmaku.serversTitle")}>
                  {enabledServers.map((s) => (
                    <Button
                      key={s.id}
                      type="button"
                      aria-pressed={activeServer.id === s.id}
                      onClick={() => setServerId(s.id)}
                      className="ios-filter-pill is-toolbar-action min-h-9 px-3 text-[12.5px] shrink-0 whitespace-nowrap"
                    >
                      {s.name}
                    </Button>
                  ))}
                </div>
              )}
              <div className="flex items-stretch gap-2">
                <Input
                  className={`flex-1 min-w-0 ${isMobile ? "min-h-11 text-[16px]" : "min-h-10"}`}
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void runSearch(); } }}
                  placeholder={tr("danmaku.searchPlaceholder")}
                />
                <Button type="button" variant="primary" className={`shrink-0 inline-flex items-center gap-1.5 ${isMobile ? "min-h-11 px-4" : "min-h-10 px-4"}`} disabled={searching} onClick={() => void runSearch()}>
                  {searching ? <Loader className="w-4 h-4 spinner" /> : <ISearch size={14} />}
                  <span>{tr("common.search")}</span>
                </Button>
              </div>
              {searchErr && <div className="text-[12.5px] text-err">{searchErr}</div>}
              {!selectedAnime && results.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {results.map((item) => (
                    <button
                      key={item.animeId}
                      type="button"
                      className="hg-dm-list-btn"
                      onClick={() => void selectAnime(item)}
                    >
                      <span className="truncate text-[13.5px]">{item.animeTitle}</span>
                      <span className="text-[11.5px] text-mut shrink-0">
                        {item.typeDescription || ""}
                        {item.episodeCount > 0 ? ` · ${item.episodeCount}` : ""}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {selectedAnime && (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[13.5px] font-medium text-on truncate">{selectedAnime.animeTitle}</div>
                    <Button type="button" variant="secondary" onClick={() => { setSelectedAnime(null); setAnimeEpisodes([]); }}>
                      {tr("common.back")}
                    </Button>
                  </div>
                  {episodesLoading ? (
                    <div className="grid place-items-center py-6"><Loader className="w-5 h-5 spinner" /></div>
                  ) : (
                    <div className="hg-dm-grid-eps">
                      {animeEpisodes.map((ep, idx) => (
                        <Button
                          key={ep.episodeId}
                          type="button"
                          variant="secondary"
                          onClick={() => pickEpisode(ep)}
                          className="truncate text-[12px]"
                        >
                          {ep.episodeTitle || `#${ep.episodeNumber ?? idx + 1}`}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === "style" && <DanmakuStyleControls />}
      </div>
      {managerOpen && <DanmakuServerManagerModal open={managerOpen} onClose={() => setManagerOpen(false)} />}
    </div>
  );

  if (isMobile) {
    return (
      <Sheet open={open} onClose={onClose} label={tr("danmaku.title")} z={`playback-settings-overlay feed-panel-overlay${useSideDrawer ? " is-landscape-drawer" : ""}`} avoidNativeKeyboard>
        {body}
      </Sheet>
    );
  }
  return (
    <Modal open={open} onClose={onClose} width={500} label={tr("danmaku.title")}>
      {body}
    </Modal>
  );
}
