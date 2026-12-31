import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import type { Episode } from "../shared/api/types";
import { tr } from "../shared/i18n";
import { Button, Input, SegmentedControl } from "../shared/ui/ios/controls";
import { SourceSelect, type SourceChoice } from "../shared/ui/SourceSelect";
import { DialogHeader, Empty, Modal, Toggle } from "../shared/ui/ui";
import {
  cancelDownloadTask, closeDownloadModal, confirmDownloadTranscode, openDownloadCacheDir,
  refreshDownloadSettings, removeDownloadTask, revealDownloadTask,
  setDownloadModalTab, startDownloadTask, updateDownloadSettings,
  useDownloadModalState, useDownloadSettings, useDownloadTasks,
  type DownloadModalTab, type DownloadTaskStatus,
} from "./downloadStore";
import { IDownload } from "./icons";

const CHUNK_SIZE = 50;
const FFMPEG_DOWNLOAD_URL = "https://ffmpeg.org/download.html";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  return `${val >= 100 || u === 0 ? Math.round(val) : val.toFixed(1)} ${units[u]}`;
}

function formatEpisodeRangeLabel(selectedEps: number[], totalSeriesEps: number): string | undefined {
  const nums = Array.from(new Set(selectedEps.filter((n) => Number.isFinite(n) && n > 0)))
    .map((n) => Math.trunc(n))
    .sort((a, b) => a - b);
  if (nums.length === 0) return undefined;
  if (nums.length === 1) {
    return totalSeriesEps > 1 ? tr("ext.downloadEpList", String(nums[0])) : undefined;
  }
  const runs: Array<[number, number]> = [];
  for (const n of nums) {
    const last = runs[runs.length - 1];
    if (last && n === last[1] + 1) {
      last[1] = n;
    } else {
      runs.push([n, n]);
    }
  }
  if (runs.length === 1) {
    return tr("ext.downloadEpRange", runs[0][0], runs[0][1]);
  }
  if (runs.length <= 3) {
    const joined = runs.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(",");
    return tr("ext.downloadEpList", joined);
  }
  return tr("ext.downloadEpRangeCount", nums[0], nums[nums.length - 1], nums.length);
}

function statusLabel(status: DownloadTaskStatus): string {
  switch (status) {
    case "queued": return tr("ext.downloadStatusQueued");
    case "downloading": return tr("ext.downloadStatusDownloading");
    case "merging": return tr("ext.downloadStatusMerging");
    case "awaitingTranscode": return tr("ext.downloadStatusAwaitingTranscode");
    case "transcoding": return tr("ext.downloadStatusTranscoding");
    case "completed": return tr("ext.downloadStatusCompleted");
    case "failed": return tr("ext.downloadStatusFailed");
    case "cancelled": return tr("ext.downloadStatusCancelled");
  }
}

function statusTextClass(status: DownloadTaskStatus): string {
  switch (status) {
    case "completed": return "text-mint font-medium";
    case "failed": return "text-danger font-medium";
    case "merging":
    case "awaitingTranscode":
    case "transcoding":
      return "text-amber font-medium";
    default: return "";
  }
}

export function DownloadModal() {
  const modal = useDownloadModalState();
  const tasks = useDownloadTasks();
  const settings = useDownloadSettings();

  const ctx = modal.context;
  const effectiveEpisodes: Episode[] = useMemo(() => {
    if (!ctx) return [];
    if (ctx.episodes.length > 0) return ctx.episodes;
    return [{ ep_num: ctx.currentEp || 1, title: ctx.title, duration: 0, status: 1 }];
  }, [ctx]);

  const [selectedEps, setSelectedEps] = useState<number[]>([]);
  const [selectedQuality, setSelectedQuality] = useState<string>("highest");
  const [mergeEpisodes, setMergeEpisodes] = useState(true);
  const [epChunk, setEpChunk] = useState(0);
  const [starting, setStarting] = useState(false);
  const [dirDraft, setDirDraft] = useState("");
  const [ffmpegDraft, setFfmpegDraft] = useState("");
  const [savingDir, setSavingDir] = useState(false);
  const [savingFfmpeg, setSavingFfmpeg] = useState(false);
  const [savingCache, setSavingCache] = useState(false);
  const [redetecting, setRedetecting] = useState(false);
  const [dirSaved, setDirSaved] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [deleteLocalFiles, setDeleteLocalFiles] = useState(false);
  const [removingTask, setRemovingTask] = useState(false);
  const [transcodePromptId, setTranscodePromptId] = useState<string | null>(null);
  const [dismissedTranscodeIds, setDismissedTranscodeIds] = useState<string[]>([]);
  const [confirmingTranscode, setConfirmingTranscode] = useState(false);
  const lastClickedEpRef = useRef<number | null>(null);
  const confirmRemoveTask = useMemo(
    () => (confirmRemoveId ? tasks.find((t) => t.id === confirmRemoveId) ?? null : null),
    [confirmRemoveId, tasks],
  );
  const activeTranscodeTask = useMemo(() => {
    if (transcodePromptId) {
      const picked = tasks.find(
        (t) => t.id === transcodePromptId && t.status === "awaitingTranscode" && t.transcodePrompt,
      );
      if (picked) return picked;
    }
    return tasks.find(
      (t) =>
        t.status === "awaitingTranscode"
        && t.transcodePrompt
        && !dismissedTranscodeIds.includes(t.id),
    ) ?? null;
  }, [transcodePromptId, tasks, dismissedTranscodeIds]);

  const qualityChoices = useMemo<SourceChoice[]>(() => {
    const choices: SourceChoice[] = [
      { value: "highest", label: tr("ext.downloadQualityHighest") },
    ];
    const seen = new Set<string>(["highest", "lowest"]);
    for (const q of ctx?.qualities ?? []) {
      const val = q.value?.trim();
      if (!val || seen.has(val.toLowerCase())) continue;
      seen.add(val.toLowerCase());
      choices.push({ value: val, label: q.label });
    }
    choices.push({ value: "lowest", label: tr("ext.downloadQualityLowest") });
    return choices;
  }, [ctx?.qualities]);

  const qualityGroups = useMemo(
    () => [{ options: qualityChoices }],
    [qualityChoices],
  );

  useEffect(() => {
    if (!ctx) return;
    const defEp = ctx.currentEp || effectiveEpisodes[0]?.ep_num || 1;
    setSelectedEps([defEp]);
    lastClickedEpRef.current = defEp;
    setMergeEpisodes(true);
    const preferred = ctx.selectedQualityValue?.trim();
    const matched = preferred
      ? qualityChoices.find((c) => c.value.toLowerCase() === preferred.toLowerCase())
      : undefined;
    setSelectedQuality(matched ? matched.value : "highest");
    const idx = effectiveEpisodes.findIndex((e) => e.ep_num === defEp);
    setEpChunk(idx >= 0 ? Math.floor(idx / CHUNK_SIZE) : 0);
  }, [ctx, effectiveEpisodes, qualityChoices]);

  useEffect(() => {
    if (settings?.downloadDir) {
      setDirDraft(settings.downloadDir);
    }
  }, [settings?.downloadDir]);

  useEffect(() => {
    if (settings) {
      setFfmpegDraft(settings.ffmpegCustomPath || "");
    }
  }, [settings?.ffmpegCustomPath]);

  const selectedSet = useMemo(() => new Set(selectedEps), [selectedEps]);
  const totalChunks = Math.ceil(effectiveEpisodes.length / CHUNK_SIZE);
  const visibleEpisodes = useMemo(
    () => effectiveEpisodes.slice(epChunk * CHUNK_SIZE, (epChunk + 1) * CHUNK_SIZE),
    [effectiveEpisodes, epChunk],
  );

  const toggleEp = (epNum: number, shiftKey = false) => {
    const anchor = lastClickedEpRef.current;
    lastClickedEpRef.current = epNum;
    if (shiftKey && anchor !== null) {
      const aIdx = effectiveEpisodes.findIndex((e) => e.ep_num === anchor);
      const bIdx = effectiveEpisodes.findIndex((e) => e.ep_num === epNum);
      if (aIdx >= 0 && bIdx >= 0) {
        const [from, to] = aIdx <= bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
        const rangeNums = effectiveEpisodes.slice(from, to + 1).map((e) => e.ep_num);
        setSelectedEps((prev) => Array.from(new Set([...prev, ...rangeNums])));
        return;
      }
    }
    setSelectedEps((prev) =>
      prev.includes(epNum) ? prev.filter((x) => x !== epNum) : [...prev, epNum],
    );
  };

  const handleStart = async () => {
    if (!ctx || selectedEps.length === 0 || starting) return;
    setStarting(true);
    try {
      const resolvedPreferHevc = selectedQuality === "hevc"
        ? true
        : selectedQuality === "main"
          ? false
          : ctx.preferHevc;
      const ordered = effectiveEpisodes
        .filter((e) => selectedSet.has(e.ep_num))
        .map((e) => ({
          ep: e.ep_num,
          title: e.title || undefined,
          // Always resolve via the unified backend quality policy when videoId > 0 so Episode 1
          // and Episodes 2..N select the exact same stream tier instead of mixing player ABR hints.
          streamUrl: ctx.videoId <= 0 && e.ep_num === ctx.currentEp ? ctx.currentStreamUrl : undefined,
        }));
      const episodeRangeLabel = formatEpisodeRangeLabel(
        ordered.map((e) => e.ep),
        effectiveEpisodes.length,
      );
      const id = await startDownloadTask({
        videoId: ctx.videoId,
        title: ctx.title || String(ctx.videoId),
        mergeEpisodes: ordered.length > 1 && mergeEpisodes,
        episodes: ordered,
        preferHevc: resolvedPreferHevc,
        preferQuality: selectedQuality,
        episodeRangeLabel,
      });
      if (id) {
        setDownloadModalTab("queue");
      }
    } finally {
      setStarting(false);
    }
  };

  const handleSaveDir = async () => {
    if (savingDir || !dirDraft.trim()) return;
    setSavingDir(true);
    try {
      const ok = await updateDownloadSettings(
        { downloadDir: dirDraft.trim() },
        tr("ext.downloadDirSaved"),
      );
      if (ok) {
        setDirSaved(true);
        window.setTimeout(() => setDirSaved(false), 1800);
      }
    } finally {
      setSavingDir(false);
    }
  };

  const handleToggleKeepCache = async (nextKeep: boolean) => {
    const dir = (settings?.downloadDir || dirDraft).trim();
    if (!dir || savingCache) return;
    setSavingCache(true);
    try {
      await updateDownloadSettings(
        { downloadDir: dir, keepEpisodeCache: nextKeep },
        tr("ext.downloadSettingsSaved"),
      );
    } finally {
      setSavingCache(false);
    }
  };

  const handleSaveFfmpegPath = async (overridePath?: string) => {
    const dir = (settings?.downloadDir || dirDraft).trim();
    if (!dir || savingFfmpeg) return;
    const nextPath = overridePath !== undefined ? overridePath : ffmpegDraft.trim();
    setSavingFfmpeg(true);
    try {
      const ok = await updateDownloadSettings(
        { downloadDir: dir, ffmpegCustomPath: nextPath },
        tr("ext.downloadSettingsSaved"),
      );
      if (ok && overridePath !== undefined) {
        setFfmpegDraft(overridePath);
      }
    } finally {
      setSavingFfmpeg(false);
    }
  };

  const handleRedetectFfmpeg = async () => {
    if (redetecting) return;
    setRedetecting(true);
    try {
      await refreshDownloadSettings();
    } finally {
      setRedetecting(false);
    }
  };

  const handleOpenFfmpegSite = () => {
    api.openUrl(FFMPEG_DOWNLOAD_URL).catch(() => {
      window.open(FFMPEG_DOWNLOAD_URL, "_blank", "noopener,noreferrer");
    });
  };

  const showPickerTab = Boolean(ctx);
  const tabs: DownloadModalTab[] = showPickerTab
    ? ["picker", "queue", "settings"]
    : ["queue", "settings"];
  const activeTab: DownloadModalTab = tabs.includes(modal.tab) ? modal.tab : tabs[0];
  const activeTabIndex = Math.max(0, tabs.indexOf(activeTab));

  const ffmpegStatusText = settings?.ffmpegSource === "custom"
    ? tr("ext.downloadFfmpegStatusCustom")
    : settings?.ffmpegAvailable
      ? tr("ext.downloadFfmpegStatusAuto")
      : tr("ext.downloadFfmpegStatusMissing");

  const handleConfirmRemove = async () => {
    if (!confirmRemoveTask || removingTask) return;
    setRemovingTask(true);
    try {
      const ok = await removeDownloadTask(
        confirmRemoveTask.id,
        Boolean(confirmRemoveTask.outputPath) && deleteLocalFiles,
      );
      if (ok) {
        setConfirmRemoveId(null);
        setDeleteLocalFiles(false);
      }
    } finally {
      setRemovingTask(false);
    }
  };

  return (
    <>
      <Modal
        open={modal.open}
        onClose={closeDownloadModal}
        width={640}
        label={tr("ext.downloadTitle")}
      >
        <div className="ext-dl-modal">
          <DialogHeader title={tr("ext.downloadTitle")} onClose={closeDownloadModal} />

        <div className="ext-dl-tabs-wrap">
          <SegmentedControl activeIndex={activeTabIndex}>
            {showPickerTab && (
              <button
                type="button"
                aria-pressed={activeTab === "picker"}
                onClick={() => setDownloadModalTab("picker")}
              >
                {tr("ext.downloadTabPicker")}
              </button>
            )}
            <button
              type="button"
              aria-pressed={activeTab === "queue"}
              onClick={() => setDownloadModalTab("queue")}
            >
              {tr("ext.downloadTabQueueCount", tasks.length)}
            </button>
            <button
              type="button"
              aria-pressed={activeTab === "settings"}
              onClick={() => setDownloadModalTab("settings")}
            >
              {tr("ext.downloadTabSettings")}
            </button>
          </SegmentedControl>
        </div>

        <div className="ext-dl-body">
          {activeTab === "picker" && ctx && (
            <>
              <div className="ext-dl-card">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold truncate">{ctx.title}</div>
                    <div className="text-[12px] text-mut mt-0.5">
                      {tr("ext.downloadSelectedCount", selectedEps.length, effectiveEpisodes.length)}
                    </div>
                  </div>
                  {effectiveEpisodes.length > 1 && (
                    <div className="flex flex-wrap gap-1.5 shrink-0">
                      <Button
                        type="button"
                        variant="secondary"
                        className="h-8 px-2.5 text-[12px]"
                        onClick={() => setSelectedEps(effectiveEpisodes.map((e) => e.ep_num))}
                      >
                        {tr("ext.downloadSelectAll")}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        className="h-8 px-2.5 text-[12px]"
                        onClick={() => setSelectedEps([ctx.currentEp || effectiveEpisodes[0].ep_num])}
                      >
                        {tr("ext.downloadSelectCurrent")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-8 px-2.5 text-[12px]"
                        onClick={() => setSelectedEps([])}
                      >
                        {tr("ext.downloadSelectNone")}
                      </Button>
                    </div>
                  )}
                </div>

                {totalChunks > 1 && (
                  <div className="flex flex-wrap gap-1.5">
                    {Array.from({ length: totalChunks }, (_, idx) => {
                      const start = idx * CHUNK_SIZE + 1;
                      const end = Math.min(effectiveEpisodes.length, (idx + 1) * CHUNK_SIZE);
                      return (
                        <Button
                          key={idx}
                          type="button"
                          variant={epChunk === idx ? "primary" : "secondary"}
                          className="h-7 px-2.5 text-[11px]"
                          onClick={() => setEpChunk(idx)}
                        >
                          {`${start}-${end}`}
                        </Button>
                      );
                    })}
                  </div>
                )}

                <div className="ext-dl-ep-grid">
                  {visibleEpisodes.map((ep) => {
                    const selected = selectedSet.has(ep.ep_num);
                    const epLabel = ep.title?.trim() || tr("ext.epNumber", ep.ep_num);
                    return (
                      <button
                        key={ep.ep_num}
                        type="button"
                        aria-pressed={selected}
                        title={epLabel}
                        className={`ext-dl-ep-chip ${selected ? "is-selected" : ""}`}
                        onClick={(e) => toggleEp(ep.ep_num, e.shiftKey)}
                      >
                        {epLabel}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="ext-dl-card">
                <div className="ext-dl-quality-row">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-semibold">
                      {tr("ext.downloadQualityLabel")}
                    </div>
                    <div className="text-[12px] text-mut mt-0.5 leading-snug">
                      {tr("ext.downloadQualityHint")}
                    </div>
                  </div>
                  <div className="ext-dl-quality-select">
                    <SourceSelect
                      label={tr("ext.downloadQualityLabel")}
                      value={selectedQuality}
                      groups={qualityGroups}
                      onChange={setSelectedQuality}
                      mode="menu"
                      align="end"
                    />
                  </div>
                </div>
              </div>

              {effectiveEpisodes.length > 1 && (
                <div className="ext-dl-card">
                  <label className="flex items-start gap-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-0.5 accent-primary"
                      checked={mergeEpisodes}
                      onChange={(e) => setMergeEpisodes(e.target.checked)}
                    />
                    <span className="flex flex-col">
                      <span className="text-[13px] font-semibold">
                        {tr("ext.downloadMergeLabel")}
                      </span>
                      <span className="text-[12px] text-mut mt-0.5 leading-snug">
                        {tr("ext.downloadMergeHint")}
                      </span>
                    </span>
                  </label>
                  {settings && !settings.ffmpegAvailable && mergeEpisodes && (
                    <div className="ext-dl-inline-banner">
                      <span className="min-w-0 flex-1">{tr("ext.downloadBuiltInMergeActive")}</span>
                      <Button
                        type="button"
                        variant="secondary"
                        className="h-7 px-2.5 text-[11px] shrink-0"
                        onClick={() => setDownloadModalTab("settings")}
                      >
                        {tr("ext.downloadGoSettings")}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="text-[12px] text-mut truncate min-w-0">
                  {settings?.downloadDir
                    ? tr("ext.downloadSaveTo", settings.downloadDir)
                    : tr("ext.downloadSaveDefault")}
                </div>
                <Button
                  type="button"
                  variant="primary"
                  disabled={selectedEps.length === 0 || starting}
                  onClick={() => void handleStart()}
                >
                  {starting ? tr("ext.downloadStarting") : tr("ext.downloadStartBtn")}
                </Button>
              </div>
            </>
          )}

          {activeTab === "queue" && (
            <>
              {settings && !settings.ffmpegAvailable && (
                <div className="ext-dl-callout is-warn">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 text-[12px] leading-snug">
                      {tr("ext.downloadBuiltInMergeActive")}
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      className="h-7 px-2.5 text-[11px] shrink-0"
                      onClick={() => setDownloadModalTab("settings")}
                    >
                      {tr("ext.downloadGoSettings")}
                    </Button>
                  </div>
                </div>
              )}

              {tasks.length === 0 ? (
                <Empty
                  icon={<IDownload size={28} />}
                  title={tr("ext.downloadEmpty")}
                />
              ) : (
                <div className="flex flex-col gap-2.5">
                  {tasks.map((task) => {
                    const active =
                      task.status === "queued"
                      || task.status === "downloading"
                      || task.status === "merging"
                      || task.status === "awaitingTranscode"
                      || task.status === "transcoding";
                    const pct = Math.max(0, Math.min(100, Math.round(task.progress * 100)));
                    const epProgress = task.totalEpisodes > 1
                      ? tr("ext.downloadEpisodeProgress", Math.min(task.completedEpisodes + (active ? 1 : 0), task.totalEpisodes), task.totalEpisodes)
                      : "";
                    const byteInfo = task.totalBytes && task.totalBytes > 0
                      ? `${formatBytes(task.downloadedBytes)} / ${formatBytes(task.totalBytes)}`
                      : formatBytes(task.downloadedBytes);
                    const segInfo = task.segmentTotal > 0
                      ? `${task.segmentDone}/${task.segmentTotal}`
                      : "";

                    return (
                      <div key={task.id} className="ext-dl-card">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold truncate">{task.title}</div>
                            <div className="text-[11px] text-mut mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 tabular-nums">
                              <span className={statusTextClass(task.status)}>{statusLabel(task.status)}</span>
                              {active && pct > 0 && <span>{`${pct}%`}</span>}
                              {task.episodeRangeLabel && <span>{task.episodeRangeLabel}</span>}
                              {epProgress && <span>{epProgress}</span>}
                              {segInfo && <span>{segInfo}</span>}
                              {task.downloadedBytes > 0 && <span>{byteInfo}</span>}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {task.status === "awaitingTranscode" && task.transcodePrompt && (
                              <Button
                                type="button"
                                variant="primary"
                                className="h-7 px-2.5 text-[11px]"
                                onClick={() => {
                                  setDismissedTranscodeIds((prev) => prev.filter((id) => id !== task.id));
                                  setTranscodePromptId(task.id);
                                }}
                              >
                                {tr("ext.downloadTranscodeOpenBtn")}
                              </Button>
                            )}
                            {active ? (
                              <Button
                                type="button"
                                variant="secondary"
                                className="h-7 px-2.5 text-[11px]"
                                onClick={() => void cancelDownloadTask(task.id)}
                              >
                                {tr("common.cancel")}
                              </Button>
                            ) : (
                              <>
                                {task.status === "completed" && task.outputPath && settings?.revealSupported && (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    className="h-7 px-2.5 text-[11px]"
                                    onClick={() => void revealDownloadTask(task.id)}
                                  >
                                    {tr("ext.downloadOpenFolder")}
                                  </Button>
                                )}
                                <Button
                                  type="button"
                                  variant="ghost"
                                  className="h-7 px-2.5 text-[11px]"
                                  onClick={() => {
                                    setDeleteLocalFiles(false);
                                    setConfirmRemoveId(task.id);
                                  }}
                                >
                                  {tr("ext.downloadRemove")}
                                </Button>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="ext-dl-progress-bar">
                          <div className={`ext-dl-progress-fill is-${task.status}`} style={{ width: `${pct}%` }} />
                        </div>

                        {task.outputPath && task.status === "completed" && (
                          <div className="text-[11px] text-mut truncate" title={task.outputPath}>
                            {task.outputPath}
                          </div>
                        )}

                        {task.status === "awaitingTranscode" && task.transcodePrompt && (
                          <div className="text-[11px] text-amber leading-snug">
                            {tr(
                              "ext.downloadTranscodeInlineHint",
                              `${task.transcodePrompt.targetWidth}×${task.transcodePrompt.targetHeight}`,
                              task.transcodePrompt.targetVideoCodec.toUpperCase(),
                            )}
                          </div>
                        )}

                        {task.mergeFallbackReason && task.status === "completed" && (
                          <div className="text-[11px] text-amber leading-snug">
                            {tr("ext.downloadMergeFallbackNotice")}
                          </div>
                        )}

                        {task.error && (
                          <div role="alert" className="text-[11px] text-danger leading-snug break-all">
                            {formatUserError(task.error)}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {activeTab === "settings" && (
            <>
              <div className="ext-dl-card ext-dl-card-compact">
                <div className="text-[12.5px] font-semibold">
                  {tr("ext.downloadDirLabel")}
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    value={dirDraft}
                    onChange={(e) => setDirDraft(e.target.value)}
                    aria-label={tr("ext.downloadDirLabel")}
                    className="flex-1 min-w-0 h-9"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    className="h-9 px-3 text-[12.5px] shrink-0"
                    disabled={savingDir || !dirDraft.trim()}
                    onClick={() => void handleSaveDir()}
                  >
                    {dirSaved ? tr("ext.downloadDirSaved") : tr("ext.downloadDirSave")}
                  </Button>
                </div>

                {settings?.cacheDir && (
                  <div className="ext-dl-cache-row">
                    <div className="min-w-0 flex-1">
                      <div className="text-[11px] font-medium text-mut">
                        {tr("ext.downloadCacheDirLabel")}
                      </div>
                      <div className="ext-dl-mono-path" title={settings.cacheDir}>
                        {settings.cacheDir}
                      </div>
                    </div>
                    {settings.revealSupported && (
                      <Button
                        type="button"
                        variant="secondary"
                        className="h-7 px-2.5 text-[11.5px] shrink-0"
                        onClick={() => void openDownloadCacheDir()}
                      >
                        {tr("ext.downloadCacheOpen")}
                      </Button>
                    )}
                  </div>
                )}

                <div className="ext-dl-divider" />

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-semibold">
                      {tr("ext.downloadKeepCacheLabel")}
                    </div>
                    <div className="text-[11.5px] text-mut mt-0.5 leading-snug">
                      {tr("ext.downloadKeepCacheHint")}
                    </div>
                  </div>
                  <div className="shrink-0">
                    <Toggle
                      on={settings?.keepEpisodeCache ?? true}
                      disabled={savingCache}
                      label={tr("ext.downloadKeepCacheLabel")}
                      onChange={(next) => void handleToggleKeepCache(next)}
                    />
                  </div>
                </div>
              </div>

              <div className="ext-dl-card ext-dl-card-compact">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[12.5px] font-semibold">
                      {tr("ext.downloadFfmpegTitle")}
                    </span>
                    <span className={`ext-dl-badge ${settings?.ffmpegAvailable ? "is-ok" : "is-warn"}`}>
                      {ffmpegStatusText}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    className="h-7 px-2.5 text-[11.5px] shrink-0"
                    disabled={redetecting}
                    onClick={() => void handleRedetectFfmpeg()}
                  >
                    {tr("ext.downloadFfmpegRedetect")}
                  </Button>
                </div>

                {settings?.ffmpegResolvedPath && (
                  <div className="ext-dl-mono-path" title={settings.ffmpegResolvedPath}>
                    {settings.ffmpegResolvedPath}
                  </div>
                )}

                <div className="flex flex-col gap-1">
                  <div className="text-[11.5px] font-medium text-mut">
                    {tr("ext.downloadFfmpegPathLabel")}
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={ffmpegDraft}
                      onChange={(e) => setFfmpegDraft(e.target.value)}
                      placeholder={tr("ext.downloadFfmpegPathPlaceholder")}
                      aria-label={tr("ext.downloadFfmpegPathLabel")}
                      className="flex-1 min-w-0 h-9"
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      className="h-9 px-3 text-[12.5px] shrink-0"
                      disabled={savingFfmpeg}
                      onClick={() => void handleSaveFfmpegPath()}
                    >
                      {tr("ext.downloadFfmpegPathSave")}
                    </Button>
                    {(settings?.ffmpegCustomPath || ffmpegDraft.trim()) && (
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-9 px-2.5 text-[12px] shrink-0"
                        disabled={savingFfmpeg}
                        onClick={() => void handleSaveFfmpegPath("")}
                      >
                        {tr("ext.downloadFfmpegPathReset")}
                      </Button>
                    )}
                  </div>
                </div>

                {settings && !settings.ffmpegAvailable && (
                  <div className="ext-dl-callout is-warn">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-[12px] font-semibold">
                          {tr("ext.downloadFfmpegInstallTitle")}
                        </div>
                        <div className="text-[11.5px] mt-0.5 leading-snug opacity-90">
                          {tr("ext.downloadFfmpegInstallGuide")}
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="primary"
                        className="h-8 px-3 text-[12px] shrink-0"
                        onClick={handleOpenFfmpegSite}
                      >
                        {tr("ext.downloadFfmpegDownloadBtn")}
                      </Button>
                    </div>
                  </div>
                )}

                <div className="ext-dl-compare">
                  <div className="text-[12px] font-semibold">
                    {tr("ext.downloadFfmpegCompareTitle")}
                  </div>
                  <ul className="ext-dl-compare-list">
                    <li>
                      <span className="ext-dl-dot is-ok" aria-hidden="true" />
                      <span>{tr("ext.downloadFfmpegWithItem")}</span>
                    </li>
                    <li>
                      <span className="ext-dl-dot is-muted" aria-hidden="true" />
                      <span>{tr("ext.downloadFfmpegWithoutItem")}</span>
                    </li>
                  </ul>
                </div>
              </div>
            </>
          )}
        </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(confirmRemoveTask)}
        onClose={() => {
          if (!removingTask) setConfirmRemoveId(null);
        }}
        width={440}
        label={tr("ext.downloadRemoveConfirmTitle")}
      >
        {confirmRemoveTask && (
          <div className="ext-dl-confirm">
            <DialogHeader
              title={tr("ext.downloadRemoveConfirmTitle")}
              onClose={() => {
                if (!removingTask) setConfirmRemoveId(null);
              }}
            />
            <div className="ext-dl-confirm-body">
              <div className="text-[13px] font-semibold break-words">
                {confirmRemoveTask.title}
                {confirmRemoveTask.episodeRangeLabel ? ` · ${confirmRemoveTask.episodeRangeLabel}` : ""}
              </div>
              <div className="text-[12.5px] text-mut leading-relaxed">
                {tr("ext.downloadRemoveConfirmDesc")}
              </div>
              {confirmRemoveTask.outputPath && (
                <label className="ext-dl-confirm-check">
                  <input
                    type="checkbox"
                    className="mt-0.5 accent-primary shrink-0"
                    checked={deleteLocalFiles}
                    disabled={removingTask}
                    onChange={(e) => setDeleteLocalFiles(e.target.checked)}
                  />
                  <span className="flex flex-col min-w-0">
                    <span className="text-[13px] font-medium">
                      {tr("ext.downloadRemoveDeleteLocal")}
                    </span>
                    <span className="text-[11.5px] text-mut mt-0.5 leading-snug">
                      {tr("ext.downloadRemoveRecycleBinNote")}
                    </span>
                    <span className="ext-dl-mono-path mt-1" title={confirmRemoveTask.outputPath}>
                      {confirmRemoveTask.outputPath}
                    </span>
                  </span>
                </label>
              )}
              <div className="flex items-center justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={removingTask}
                  onClick={() => setConfirmRemoveId(null)}
                >
                  {tr("common.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  disabled={removingTask}
                  onClick={() => void handleConfirmRemove()}
                >
                  {removingTask ? tr("ext.downloadRemoving") : tr("ext.downloadRemoveConfirmBtn")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(activeTranscodeTask)}
        onClose={() => {
          if (!confirmingTranscode && activeTranscodeTask) {
            setTranscodePromptId(null);
            setDismissedTranscodeIds((prev) =>
              prev.includes(activeTranscodeTask.id) ? prev : [...prev, activeTranscodeTask.id],
            );
          }
        }}
        width={480}
        label={tr("ext.downloadTranscodeTitle")}
      >
        {activeTranscodeTask && activeTranscodeTask.transcodePrompt && (
          <div className="ext-dl-confirm">
            <DialogHeader
              title={tr("ext.downloadTranscodeTitle")}
              onClose={() => {
                if (!confirmingTranscode) {
                  setTranscodePromptId(null);
                  setDismissedTranscodeIds((prev) =>
                    prev.includes(activeTranscodeTask.id) ? prev : [...prev, activeTranscodeTask.id],
                  );
                }
              }}
            />
            <div className="ext-dl-confirm-body">
              <div className="text-[13px] font-semibold break-words">
                {activeTranscodeTask.title}
                {activeTranscodeTask.episodeRangeLabel ? ` · ${activeTranscodeTask.episodeRangeLabel}` : ""}
              </div>
              <div className="text-[12.5px] text-mut leading-relaxed">
                {tr(
                  "ext.downloadTranscodeDesc",
                  activeTranscodeTask.transcodePrompt.mismatchedCount,
                  activeTranscodeTask.transcodePrompt.totalEpisodes,
                )}
              </div>
              <div className="ext-dl-transcode-box">
                <div className="text-[11.5px] text-mut">
                  {tr("ext.downloadTranscodeDiffLabel", activeTranscodeTask.transcodePrompt.reasonDetail)}
                </div>
                <div className="ext-dl-transcode-spec">
                  {tr(
                    "ext.downloadTranscodeTargetSpec",
                    `${activeTranscodeTask.transcodePrompt.targetWidth}×${activeTranscodeTask.transcodePrompt.targetHeight}`,
                    activeTranscodeTask.transcodePrompt.targetVideoCodec.toUpperCase(),
                    Math.round(activeTranscodeTask.transcodePrompt.targetFps),
                    `${Math.round(activeTranscodeTask.transcodePrompt.targetAudioRate / 1000)}kHz`,
                  )}
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={confirmingTranscode}
                  onClick={() => {
                    if (confirmingTranscode) return;
                    setConfirmingTranscode(true);
                    void confirmDownloadTranscode(activeTranscodeTask.id, false).finally(() => {
                      setConfirmingTranscode(false);
                      setTranscodePromptId(null);
                    });
                  }}
                >
                  {tr("ext.downloadTranscodeKeepEpisodesBtn")}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  disabled={confirmingTranscode}
                  onClick={() => {
                    if (confirmingTranscode) return;
                    setConfirmingTranscode(true);
                    void confirmDownloadTranscode(activeTranscodeTask.id, true).finally(() => {
                      setConfirmingTranscode(false);
                      setTranscodePromptId(null);
                    });
                  }}
                >
                  {confirmingTranscode ? tr("ext.downloadStatusTranscoding") : tr("ext.downloadTranscodeConfirmBtn")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
