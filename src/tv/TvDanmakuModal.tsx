import { useState } from "react";
import { api } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import type { DanmakuAnimeOption, DanmakuEpisodeOption } from "../shared/api/types";
import { tr } from "../shared/i18n";
import {
  addDanmakuServer,
  getEnabledDanmakuServers,
  moveDanmakuServer,
  removeDanmakuServer,
  updateDanmakuConfig,
  updateDanmakuServer,
  useDanmakuConfig,
  type DanmakuArea,
  type DanmakuSpeed,
} from "../features/danmaku/danmakuStore";
import type { DanmakuController } from "../features/danmaku/useDanmakuSession";
import { TvModal } from "./ui";

const AREA_OPTIONS: readonly DanmakuArea[] = [0.25, 0.5, 0.75, 1];
const SPEED_OPTIONS: readonly DanmakuSpeed[] = [0.6, 1, 1.35, 1.7];

export function TvDanmakuSettingsModal({ onClose }: { onClose: () => void }) {
  const cfg = useDanmakuConfig();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [allowLocalHttp, setAllowLocalHttp] = useState(false);
  const [msg, setMsg] = useState("");
  const [testing, setTesting] = useState(false);

  const handleTest = async () => {
    const target = url.trim();
    if (!target) return;
    setTesting(true);
    setMsg("");
    try {
      const res = await api.danmakuTestServer({
        serverUrl: target,
        token: token.trim() || null,
        allowLocalHttp,
      });
      setMsg(res.ok ? tr("danmaku.testOkMs", res.latencyMs) : (res.message ? formatUserError(res.message) : tr("danmaku.testFailed")));
    } catch (e) {
      setMsg(formatUserError(e));
    } finally {
      setTesting(false);
    }
  };

  const handleAdd = () => {
    const target = url.trim();
    if (!/^https?:\/\//i.test(target)) {
      setMsg(tr("danmaku.serverUrlInvalid"));
      return;
    }
    if (!allowLocalHttp && /^http:\/\//i.test(target)) {
      setMsg(tr("danmaku.enableLocalHttpHint"));
      return;
    }
    addDanmakuServer({
      name: name.trim() || target.replace(/^https?:\/\//i, "").split("/")[0] || tr("danmaku.title"),
      url: target,
      token: token.trim() || undefined,
      allowLocalHttp,
      enabled: true,
    });
    setName("");
    setUrl("");
    setToken("");
    setAllowLocalHttp(false);
    setMsg("");
  };

  return (
    <TvModal id="tv-danmaku-settings" title={tr("danmaku.title")} onClose={onClose}>
      <div className="tv-modal-scroll" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div className="tv-setting-actions">
          <button
            type="button"
            data-tv-focus="true"
            className={`tv-pill ${cfg.enabled ? "is-active" : ""}`}
            onClick={() => updateDanmakuConfig({ enabled: !cfg.enabled })}
          >
            {tr("danmaku.showDanmaku")}: {cfg.enabled ? tr("common.on") : tr("common.off")}
          </button>
          <button
            type="button"
            data-tv-focus="true"
            className={`tv-pill ${cfg.autoMatchMode === "all" ? "is-active" : ""}`}
            onClick={() => updateDanmakuConfig({ autoMatchMode: cfg.autoMatchMode === "all" ? "selected" : "all" })}
          >
            {tr("danmaku.autoMatchMode")}: {cfg.autoMatchMode === "all" ? tr("danmaku.autoMatchAll") : tr("danmaku.autoMatchSelected")}
          </button>
          <button
            type="button"
            data-tv-focus="true"
            className={`tv-pill ${cfg.mergeDuplicates ? "is-active" : ""}`}
            onClick={() => updateDanmakuConfig({ mergeDuplicates: !cfg.mergeDuplicates })}
          >
            {tr("danmaku.mergeDuplicates")}: {cfg.mergeDuplicates ? tr("common.on") : tr("common.off")}
          </button>
        </div>

        <div className="tv-setting-actions">
          {AREA_OPTIONS.map((a) => (
            <button
              key={a}
              type="button"
              data-tv-focus="true"
              className={`tv-pill ${cfg.area === a ? "is-active" : ""}`}
              onClick={() => updateDanmakuConfig({ area: a })}
            >
              {tr("danmaku.area")}: {a === 1 ? tr("danmaku.areaFull") : `${Math.round(a * 100)}%`}
            </button>
          ))}
        </div>

        <div className="tv-setting-actions">
          {SPEED_OPTIONS.map((sp) => (
            <button
              key={sp}
              type="button"
              data-tv-focus="true"
              className={`tv-pill ${cfg.speed === sp ? "is-active" : ""}`}
              onClick={() => updateDanmakuConfig({ speed: sp })}
            >
              {tr("danmaku.speed")}: {sp}x
            </button>
          ))}
          {[18, 22, 26, 30].map((fs) => (
            <button
              key={fs}
              type="button"
              data-tv-focus="true"
              className={`tv-pill ${cfg.fontSize === fs ? "is-active" : ""}`}
              onClick={() => updateDanmakuConfig({ fontSize: fs })}
            >
              {fs}px
            </button>
          ))}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 15, opacity: 0.85 }}>{tr("danmaku.addServer")}</div>
          <input
            data-tv-focus="true"
            className="tv-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={tr("danmaku.serverNamePlaceholder")}
          />
          <input
            data-tv-focus="true"
            className="tv-input"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://danmu.example.com/token"
          />
          <input
            data-tv-focus="true"
            className="tv-input"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={tr("danmaku.serverTokenPlaceholder")}
          />
          <div className="tv-setting-actions">
            <button
              type="button"
              data-tv-focus="true"
              className={`tv-pill ${allowLocalHttp ? "is-active" : ""}`}
              onClick={() => setAllowLocalHttp((v) => !v)}
            >
              {tr("danmaku.allowLocalHttp")}: {allowLocalHttp ? tr("common.on") : tr("common.off")}
            </button>
            <button type="button" data-tv-focus="true" className="tv-pill" disabled={testing} onClick={() => void handleTest()}>
              {tr("danmaku.testConnection")}
            </button>
            <button type="button" data-tv-focus="true" className="tv-pill is-primary" onClick={handleAdd}>
              {tr("common.save")}
            </button>
          </div>
          {msg && <div style={{ fontSize: 14, opacity: 0.9 }}>{msg}</div>}
        </div>

        {cfg.servers.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 15, opacity: 0.85 }}>{tr("danmaku.serversTitle")}</div>
            {cfg.servers.map((srv, idx) => (
              <div key={srv.id} className="tv-setting-actions" style={{ alignItems: "center" }}>
                <span style={{ flex: 1, minWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {srv.name} ({srv.url})
                </span>
                <button
                  type="button"
                  data-tv-focus="true"
                  className={`tv-pill ${srv.enabled ? "is-active" : ""}`}
                  onClick={() => updateDanmakuServer(srv.id, { enabled: !srv.enabled })}
                >
                  {srv.enabled ? tr("common.on") : tr("common.off")}
                </button>
                <button type="button" data-tv-focus="true" className="tv-pill" disabled={idx === 0} onClick={() => moveDanmakuServer(srv.id, -1)}>↑</button>
                <button type="button" data-tv-focus="true" className="tv-pill" disabled={idx === cfg.servers.length - 1} onClick={() => moveDanmakuServer(srv.id, 1)}>↓</button>
                <button type="button" data-tv-focus="true" className="tv-pill" onClick={() => removeDanmakuServer(srv.id)}>
                  {tr("common.delete")}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </TvModal>
  );
}

export function TvDanmakuModal({
  controller,
  onClose,
}: {
  controller: DanmakuController;
  onClose: () => void;
}) {
  const [keyword, setKeyword] = useState(controller.videoTitle);
  const [results, setResults] = useState<DanmakuAnimeOption[]>([]);
  const [selected, setSelected] = useState<DanmakuAnimeOption | null>(null);
  const [episodes, setEpisodes] = useState<DanmakuEpisodeOption[]>([]);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const servers = getEnabledDanmakuServers(controller.config);
  const activeServer = servers[0] ?? null;

  if (showSettings) {
    return <TvDanmakuSettingsModal onClose={() => setShowSettings(false)} />;
  }

  const runSearch = async () => {
    if (!activeServer || !keyword.trim()) return;
    setBusy(true);
    setErr("");
    setSelected(null);
    setEpisodes([]);
    try {
      const list = await api.danmakuSearch({
        serverUrl: activeServer.url,
        token: activeServer.token || null,
        allowLocalHttp: activeServer.allowLocalHttp,
        keyword: keyword.trim(),
      });
      setResults(list);
      if (!list.length) setErr(tr("danmaku.searchEmpty"));
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setBusy(false);
    }
  };

  const openAnime = async (anime: DanmakuAnimeOption) => {
    if (!activeServer) return;
    setSelected(anime);
    setBusy(true);
    setErr("");
    try {
      setEpisodes(await api.danmakuBangumi({
        serverUrl: activeServer.url,
        token: activeServer.token || null,
        allowLocalHttp: activeServer.allowLocalHttp,
        animeId: anime.animeId,
      }));
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <TvModal id="tv-danmaku-player" title={tr("danmaku.title")} onClose={onClose}>
      <div className="tv-modal-scroll" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div className="tv-setting-actions">
          <button
            type="button"
            data-tv-focus="true"
            className={`tv-pill ${controller.enabled ? "is-active" : ""}`}
            onClick={() => controller.setVisible(!controller.enabled)}
          >
            {tr("danmaku.showDanmaku")}: {controller.enabled ? tr("common.on") : tr("common.off")}
          </button>
          <button
            type="button"
            data-tv-focus="true"
            className={`tv-pill ${controller.autoLoadThisSource ? "is-active" : ""}`}
            onClick={() => controller.toggleAutoLoadThisSource(!controller.autoLoadThisSource)}
          >
            {tr("danmaku.autoLoadThisSource")}: {controller.autoLoadThisSource ? tr("common.on") : tr("common.off")}
          </button>
          <button type="button" data-tv-focus="true" className="tv-pill" onClick={() => controller.reload(true)}>
            {tr("danmaku.reload")}
          </button>
          <button type="button" data-tv-focus="true" className="tv-pill" onClick={() => setShowSettings(true)}>
            {tr("danmaku.manageServers")}
          </button>
        </div>

        <div className="tv-setting-actions">
          <span style={{ fontSize: 15, opacity: 0.85 }}>
            {tr("danmaku.timeOffset")}: {controller.offsetSec > 0 ? `+${controller.offsetSec}s` : `${controller.offsetSec}s`}
          </span>
          {[-5, -0.5, 0, 0.5, 5].map((step) => (
            <button
              key={step}
              type="button"
              data-tv-focus="true"
              className="tv-pill"
              onClick={() => controller.setOffsetSec(step === 0 ? 0 : controller.offsetSec + step)}
            >
              {step === 0 ? tr("danmaku.offsetReset") : step > 0 ? `+${step}s` : `${step}s`}
            </button>
          ))}
        </div>

        {controller.matchedTitle && (
          <div style={{ fontSize: 14, opacity: 0.85 }}>
            {controller.matchedTitle}
            {controller.matchedEpisode ? ` · ${controller.matchedEpisode}` : ""}
            {` (${controller.filteredCount}/${controller.rawCount})`}
          </div>
        )}

        {activeServer && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", gap: 10 }}>
              <input
                data-tv-focus="true"
                className="tv-input"
                style={{ flex: 1 }}
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder={tr("danmaku.searchPlaceholder")}
              />
              <button type="button" data-tv-focus="true" className="tv-pill is-primary" disabled={busy} onClick={() => void runSearch()}>
                {tr("common.search")}
              </button>
            </div>
            {err && <div style={{ fontSize: 14, opacity: 0.9 }}>{err}</div>}
            {!selected && results.length > 0 && (
              <div className="tv-setting-actions">
                {results.slice(0, 12).map((item) => (
                  <button key={item.animeId} type="button" data-tv-focus="true" className="tv-pill" onClick={() => void openAnime(item)}>
                    {item.animeTitle}
                  </button>
                ))}
              </div>
            )}
            {selected && (
              <div className="tv-setting-actions">
                <button type="button" data-tv-focus="true" className="tv-pill" onClick={() => { setSelected(null); setEpisodes([]); }}>
                  {tr("common.back")}
                </button>
                {episodes.slice(0, 60).map((ep, idx) => (
                  <button
                    key={ep.episodeId}
                    type="button"
                    data-tv-focus="true"
                    className="tv-pill"
                    onClick={() => {
                      controller.bindEpisode(activeServer, selected.animeId, selected.animeTitle, episodes, ep);
                      onClose();
                    }}
                  >
                    {ep.episodeTitle || `#${ep.episodeNumber ?? idx + 1}`}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </TvModal>
  );
}
