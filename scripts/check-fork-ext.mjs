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
  "src/ext/MiniPlayerOverlay.tsx",
  "src/ext/downloadStore.ts",
  "src/ext/DownloadModal.tsx",
  "src/ext/DesktopPlayerExtControls.tsx",
  "src/ext/DesktopExtHost.tsx",
  "src-tauri/src/downloads/mod.rs",
  "src-tauri/src/downloads/stream.rs",
  "src-tauri/src/downloads/hls.rs",
  "src-tauri/src/downloads/merge.rs",
  "docs/fork-extensions.md",
];

const hookChecks = [
  {
    file: "src/app/App.tsx",
    needles: ["DesktopExtHost", "[fork-ext]", "<DesktopExtHost />"],
  },
  {
    file: "src/app/shell/DesktopChrome.tsx",
    needles: ["DesktopDownloadRailItem", "[fork-ext]", "<DesktopDownloadRailItem />"],
  },
  {
    file: "src/features/playback/PlayerControls.tsx",
    needles: ["extraControls?: ReactNode;", "{extraControls}", "[fork-ext]"],
  },
  {
    file: "src/features/feed/FeedPlayerShellChrome.tsx",
    needles: ["useDesktopFeedExt", "extraControls={desktopExtControls}", "[fork-ext]"],
  },
  {
    file: "src/features/playback/Player.tsx",
    needles: ["DesktopInlineCopyUrlButton", "<DesktopInlineCopyUrlButton url={src} />", "[fork-ext]"],
  },
  {
    file: "src-tauri/src/lib.rs",
    needles: [
      "mod downloads;",
      "downloads::bind(&dir);",
      "downloads::download_start,",
      "downloads::download_settings_set,",
      "downloads::cancel_all();",
      "[fork-ext]",
    ],
  },
  {
    file: "src/shared/i18n/backendKeys.ts",
    needles: ["error.extDownloadCancelled", "error.extDownloadWriteFailed", "[fork-ext]"],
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
