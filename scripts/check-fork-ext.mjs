#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();

const requiredFiles = [
  "src/ext/index.ts",
  "src/ext/desktopExt.css",
  "src/ext/icons.tsx",
  "src/ext/videoUrl.ts",
  "src/ext/videoInfoStore.ts",
  "src/ext/miniPlayerStore.ts",
  "src/ext/ExtPlayerWindow.tsx",
  "src/ext/MiniPlayerOverlay.tsx",
  "src/ext/downloadStore.ts",
  "src/ext/DownloadModal.tsx",
  "src/ext/sourceHubStore.ts",
  "src/ext/SourceHubModal.tsx",
  "src/ext/DesktopPlayerExtControls.tsx",
  "src/ext/DesktopExtHost.tsx",
  "src-tauri/capabilities/ext-player.json",
  "src-tauri/src/ext_player.rs",
  "src-tauri/src/source_hub.rs",
  "src-tauri/src/downloads/mod.rs",
  "src-tauri/src/downloads/stream.rs",
  "src-tauri/src/downloads/hls.rs",
  "src-tauri/src/downloads/merge.rs",
  "docs/fork-extensions.md",
];

const hookChecks = [
  {
    file: "src/main.tsx",
    needles: ["__HG_EXT_PLAYER_WINDOW__", "ExtPlayerWindow", "[fork-ext]"],
  },
  {
    file: "src/app/App.tsx",
    needles: ["DesktopExtHost", "[fork-ext]", "<DesktopExtHost />"],
  },
  {
    file: "src/app/shell/DesktopChrome.tsx",
    needles: [
      "DesktopDownloadRailItem",
      "DesktopSourceHubRailItem",
      "<DesktopSourceHubRailItem />",
      "<DesktopDownloadRailItem />",
      "[fork-ext]",
    ],
  },
  {
    file: "src/features/settings/Settings.tsx",
    needles: ["DesktopExtPlaybackSettings", "<DesktopExtPlaybackSettings />", "[fork-ext]"],
  },
  {
    file: "src/features/playback/PlayerControls.tsx",
    needles: [
      "leftExtraControls?: ReactNode;",
      "infoExtraControls?: ReactNode;",
      "extraControls?: ReactNode;",
      "keepSwipeOutsideMore?: boolean;",
      "moveDanmakuToMore?: boolean;",
      "{leftExtraControls}",
      "{infoExtraControls}",
      "{extraControls}",
      "[fork-ext]",
    ],
  },
  {
    file: "src/features/feed/FeedItemChrome.tsx",
    needles: ["DesktopSocialExtButtons", "<DesktopSocialExtButtons", "[fork-ext]"],
  },
  {
    file: "src/features/feed/FeedPlayerShellChrome.tsx",
    needles: [
      "useDesktopFeedExt",
      "{desktopExtControls.stageOverlay}",
      "leftExtraControls={desktopExtControls.leftControls}",
      "infoExtraControls={desktopExtControls.infoControls}",
      "extraControls={desktopExtControls.rightControls}",
      "[fork-ext]",
    ],
  },
  {
    file: "src/features/feed/Home.tsx",
    needles: ["registerHomeFeedDeck", "useMiniSession", "PageCoveredContext", "[fork-ext]"],
  },
  {
    file: "src/shared/model/store.tsx",
    needles: ["popFromBucket", "restoreToBucket", "[fork-ext]"],
  },
  {
    file: "src/features/playback/Player.tsx",
    needles: ["DesktopInlineCopyUrlButton", "DesktopInlineSeekButtons", "<DesktopInlineCopyUrlButton url={src} />", "[fork-ext]"],
  },
  {
    file: "src-tauri/src/lib.rs",
    needles: [
      "mod downloads;",
      "mod ext_player;",
      "mod source_hub;",
      "downloads::bind(&dir);",
      "source_hub::bind(&dir);",
      "ext_player::restore_and_track_main_window(app.handle());",
      "downloads::download_start,",
      "downloads::download_confirm_transcode,",
      "downloads::download_settings_set,",
      "ext_player::ext_player_open,",
      "ext_player::ext_player_hydrate_media,",
      "ext_player::ext_player_handback,",
      "source_hub::source_hub_catalog,",
      "source_hub::source_hub_install,",
      "source_hub::source_hub_library_patch,",
      "source_hub::source_hub_inbox,",
      "source_hub::source_hub_verify,",
      "downloads::cancel_all();",
      "ext_player::close_if_open(",
      "[fork-ext]",
    ],
  },
  {
    file: "src-tauri/src/native_player/mod.rs",
    needles: ["close_for_window", "close_for_window_blocking", "window_label"],
  },
  {
    file: "src/shared/i18n/backendKeys.ts",
    needles: [
      "error.extDownloadCancelled",
      "error.extDownloadTranscodeFailed",
      "error.extDownloadTrashFailed",
      "error.extDownloadWriteFailed",
      "error.extPlayerUnavailable",
      "error.extSourceHubRequestFailed",
      "error.extSourceHubVerifyRequired",
      "[fork-ext]",
    ],
  },
  {
    file: ".github/workflows/release.yml",
    needles: [
      "HGhubX-extensions.exe",
      "HGhubX-extensions_${v}_x64_portable.zip",
      "[fork-ext]",
    ],
  },
];

const failures = [];

for (const rel of requiredFiles) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) {
    failures.push(`Missing extension file: ${rel}`);
  }
}

for (const check of hookChecks) {
  const full = path.join(root, check.file);
  if (!fs.existsSync(full)) {
    failures.push(`Missing hooked upstream file: ${check.file}`);
    continue;
  }
  const text = fs.readFileSync(full, "utf8");
  for (const needle of check.needles) {
    if (!text.includes(needle)) {
      failures.push(`Missing hook "${needle}" in ${check.file}`);
    }
  }
}

if (failures.length > 0) {
  console.error("Fork extension integrity check failed:");
  for (const f of failures) {
    console.error(`  - ${f}`);
  }
  process.exit(1);
}

console.log(
  `check-fork-ext: ok (${requiredFiles.length} extension files, ${hookChecks.length} upstream hook files verified).`,
);
