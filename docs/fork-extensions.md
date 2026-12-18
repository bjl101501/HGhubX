# 桌面端分叉扩展模块与上游同步指南

本仓库基于上游 `HGhubX` 维护，桌面端（Windows / macOS / Linux）新增能力全部隔离在独立目录中，只在宿主入口保留少量带 `// [fork-ext]` 标记的接线点，确保合入上游更新后可快速校验并恢复全部功能。

## 隔离目录与职责

### 前端（`src/ext/`）

- [`src/ext/DesktopExtHost.tsx`](../src/ext/DesktopExtHost.tsx)：随桌面壳懒加载，统一同步页面路由与「小窗播放」切换、全局 `I` 快捷键、视频信息显示状态与下载事件桥。
- [`src/ext/MiniPlayerOverlay.tsx`](../src/ext/MiniPlayerOverlay.tsx) 与 [`src/ext/miniPlayerStore.ts`](../src/ext/miniPlayerStore.ts)：独立浮窗小窗播放器，脱离 `MainTabs` 与 `PageCoveredContext`，切去分类、设置、搜索或个人页时自动或手动接管当前播放；根据视频真实宽高自动匹配横屏或竖屏尺寸，支持拖动位置、等比缩放、进度拖动、切集、静音、复制地址与回到原播放页。
- [`src/ext/videoInfoStore.ts`](../src/ext/videoInfoStore.ts) 与 [`src/ext/desktopExt.css`](../src/ext/desktopExt.css)：把底部控制条与视频文字信息层（`.desktop-video-meta`）解耦，默认隐藏文字信息以免唤出控件时遮挡画面，可通过控制栏信息按钮或 `I` 键独立显示。
- [`src/ext/videoUrl.ts`](../src/ext/videoUrl.ts)：解析并还原本地媒体路由包裹的原始播放地址，提供一键复制视频地址动作与反馈提示。
- [`src/ext/DownloadModal.tsx`](../src/ext/DownloadModal.tsx) 与 [`src/ext/downloadStore.ts`](../src/ext/downloadStore.ts)：多集选择、合并开关、下载队列进度、保存目录配置与定位文件夹弹窗。
- [`src/ext/DesktopPlayerExtControls.tsx`](../src/ext/DesktopPlayerExtControls.tsx)：向 `PlayerControls` 提供扩展按钮（复制地址、下载、信息开关、小窗），向侧栏提供「下载管理」入口，向帖子内嵌播放器提供桌面端复制地址按钮。

### 后端（`src-tauri/src/downloads/`）

- [`src-tauri/src/downloads/mod.rs`](../src-tauri/src/downloads/mod.rs)：单队列任务调度、分集播放地址懒解析、目录与历史持久化，以及 7 个 Tauri command（`download_start`、`download_cancel`、`download_list`、`download_remove`、`download_reveal`、`download_settings_get`、`download_settings_set`）。
- [`src-tauri/src/downloads/stream.rs`](../src-tauri/src/downloads/stream.rs)：遵循严格网络策略与安全校验的 HTTP 下载器（含重定向校验、Referer/无 Referer 回退、公共 DNS 回退、断点 Range 续传、字节流解密管线与本地 MP4 CENC 解密）。
- [`src-tauri/src/downloads/hls.rs`](../src-tauri/src/downloads/hls.rs)：HLS 主列表与音轨解析、并发分片拉取、RFC 8216 AES-128 解密、`#EXT-X-MAP` 初始化段处理与按序流式落盘。
- [`src-tauri/src/downloads/merge.rs`](../src-tauri/src/downloads/merge.rs)：自动检测本机 FFmpeg，并在无 FFmpeg 时启用内置纯 Rust 无损合并器（支持 MPEG-TS 时间戳重基与连续 PID 计数、fMP4 片段重组、标准 MP4 转分片交叉封装）；若分集参数不一致无法合并，自动保留独立分集文件夹。

## 上游接线点清单（全部标注 `[fork-ext]`）

以下 7 个宿主文件仅包含极少挂钩代码（且未改动 `Feed.tsx` 等行数预算紧张的核心文件）：

1. [`src/app/App.tsx`](../src/app/App.tsx)：在 `DesktopShell` 中懒挂载 `<DesktopExtHost />`。
2. [`src/app/shell/DesktopChrome.tsx`](../src/app/shell/DesktopChrome.tsx)：在桌面侧栏加入 `<DesktopDownloadRailItem />`。
3. [`src/features/playback/PlayerControls.tsx`](../src/features/playback/PlayerControls.tsx)：新增可选 prop `extraControls?: ReactNode`。
4. [`src/features/feed/FeedPlayerShellChrome.tsx`](../src/features/feed/FeedPlayerShellChrome.tsx)：调用 `useDesktopFeedExt` 并传给 `PlayerControls`。
5. [`src/features/playback/Player.tsx`](../src/features/playback/Player.tsx)：在桌面端帖子播放器动作栏渲染 `<DesktopInlineCopyUrlButton url={src} />`。
6. [`src-tauri/src/lib.rs`](../src-tauri/src/lib.rs)：引入 `mod downloads;`、启动调用 `downloads::bind(&dir)`、注册 7 个下载 command、退出调用 `downloads::cancel_all()`。
7. [`src/shared/i18n/backendKeys.ts`](../src/shared/i18n/backendKeys.ts) 与 `i18n/packs/{zh-CN,zh-TW,en}.json`：登记 `error.extDownload*` 与 `ext.*` 语义键。

## 跟进上游更新的标准流程

每次从上游合入更新（`git merge upstream/main` 或 `git rebase upstream/main`）后，若上述 7 个文件发生冲突，只需保留各自文件内带 `[fork-ext]` 标记的接线片段，然后依次运行以下命令校验：

```sh
node scripts/check-fork-ext.mjs
pnpm check:i18n
pnpm check:i18n-packs
node scripts/check-size-budgets.mjs
node scripts/check-doc-links.mjs
node scripts/check-shell-purity.mjs
pnpm build
make test-tv
cargo test --manifest-path src-tauri/Cargo.toml --lib
```
