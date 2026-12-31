# GEMINI.md · HGhubX 桌面扩展分支协作指南

本文件面向在此仓库开启新对话的 AI 助手与维护者，补充上游规范 [`AGENTS.md`](AGENTS.md)，聚焦本分叉分支（`feat/desktop-fork-extensions`）的项目结构、隔离边界与维护者工作流约束。

> 开始修改代码前，请同时遵守 [`AGENTS.md`](AGENTS.md) 中的核心不变量（含纯壳边界、语义键 i18n、提交/PR 格式、禁止未授权合并 `main` 等）；详细设计与历史回归教训分别以 [`docs/fork-extensions.md`](docs/fork-extensions.md) 与 [`docs/lessons.md`](docs/lessons.md) 为唯一事实来源，不在本文件重复堆叠对话级排查流水账。

---

## 1. 分支定位与维护者硬性规则（新对话必读）

- **仓库与分支**：`bjl101501/HGhubX`，工作分支 `feat/desktop-fork-extensions`（当前已同步至 `main` 最新提交，含上游 `v3.10.4` 及 PR `#3`/`#4`，对应 PR `#1` 目标分支 `main`）。
- **核心目标**：在不破坏上游代码结构与行数预算的前提下，为桌面端（重点是 Windows）维护隔离式扩展能力（无边框独立播放窗与非首页默认独立播放开关、多集下载与 HEVC/MP4 无损合并、稳定分集缓存复用与回收站安全删本地文件、视频信息显隐解耦、一键复制视频地址、主窗单行播控与透明音量条、侧栏「源广场」浏览与一键更新本地源等）。

以下规则在后续对话中**无条件生效**：

1. **Windows 专属验证与构建**：除非维护者明确要求，否则**只验证和构建 Windows 端**；不要运行或触发 TV（`make test-tv` / `test-tv-remote`）、Android、iOS、macOS、Linux、HarmonyOS 或 Apple 工作流校验与打包（本仓已在 GitHub Actions 侧禁用 `TV CI` 与 `TV Release`）。
2. **UI 改动必须附带真实截图，且不得用纯黑背景**：
   - 修改任何界面、样式或交互布局后，必须使用真实构建产物（`dist/`）在无头 Chrome 中截图实测，并用读图工具自查后再交给维护者预览；
   - 播放器画面必须铺设**彩色、含明暗与亮线对比的风景/示例图片**（直接给 `<video>` 设 `backgroundImage` + `cover` 并 `removeAttribute("poster")`），严禁使用纯黑背景截图（纯黑底无法分辨透明控件边界、阴影与可读性）；
   - 截图须覆盖关键组合：主窗常规宽度（如 `1024×720`）、主窗窄屏 + 展开右侧选集栏（`900×680`）、独立播放窗竖屏（如 `420×747`）与横屏（如 `960×540`），以及本次改动的弹窗/设置界面（深/浅主题适用时同时覆验）。
3. **严禁自动推送代码/UI 改动、自动构建或自动发布**：
   - 涉及代码或 UI / 视觉的改动默认仅保留在本地工作区，待维护者看过截图并明确确认后，再执行 `git commit`、`git push` 并手动触发仅 Windows 的 Actions 构建；
   - **纯文档的简单更新**（如同步 `GEMINI.md`、`docs/**`）在跑完 `check-doc-links.mjs` 与 `check-shell-purity.mjs` 后**无需再次询问，直接提交并推送**到当前工作分支；
   - 未获维护者明确指令，禁止合并 `main`、禁止打 `v*` / `ext-v*` tag 或发布 Release。
4. **保持扩展隔离，严禁突破预算与纯壳边界**：
   - 新增逻辑优先写在 `src/ext/`、`src-tauri/src/ext_player.rs`、`src-tauri/src/downloads/`、`src-tauri/src/source_hub.rs`，不要修改行数预算紧张的上游文件（见 [`tools/size-budgets.json`](tools/size-budgets.json)）；
   - 所有用户可见文案走 `i18n/packs/{zh-CN,zh-TW,en}.json` 语义键（Rust 后端键同步登记到 [`src/shared/i18n/backendKeys.ts`](src/shared/i18n/backendKeys.ts)）；
   - 严禁在代码、脚本、截图或文档中出现任何具体外部视频站点域名、slug、私有规则或测试密钥（由 [`scripts/check-shell-purity.mjs`](scripts/check-shell-purity.mjs) 守护）。

---

## 2. 项目结构分析

### 2.1 上游基座速览

详细分层与依赖方向见 [`AGENTS.md`](AGENTS.md) 与 [`docs/architecture.md`](docs/architecture.md)，日常与桌面扩展交互最密切的目录如下：

- `src/app/`：应用装配、页栈与桌面壳（`App.tsx`、`AcceptedApp.tsx`、`shell/DesktopChrome.tsx`）。
- `src/features/feed/`：首页推荐流与播放器外壳（`Home.tsx`、`Feed.tsx`、`FeedPlayerShellChrome.tsx`、`FeedItemChrome.tsx`、`useFeedViewport.ts`、`fsIdle.ts`、`Panels.tsx`）。
- `src/features/playback/`：核心播放控件与媒体层（`VideoSurface.tsx`、`PlayerControls.tsx`、`Player.tsx`、`VideoFitButton.tsx`、`PlaybackLock.tsx`、`BufferingIndicator.tsx`、`native/`）。
- `src/features/settings/`：设置页与多桶导航（`Settings.tsx`、`SourceManager.tsx` 等）。
- `src/features/danmaku/`：弹幕渲染、匹配与快捷面板（独立播放窗直接复用 `useDanmakuSession`、`DanmakuQuickPanel`）。
- `src/shared/`：全局状态（`model/store.tsx`，含多桶 `railBucket`）、IPC 封装（`api/`）、多语言（`i18n/`）、公共弹层与提示（`ui/ui.tsx` 的 `Modal`、`DialogHeader`、`ToastHost` 与 `ACTION_TOAST_SLOT`）。
- `src/index.css` 与 `src/styles/`：上游全局样式与主题变量（`--p-*`、`--ios-edge` 等）。**注意**：合并上游后需检查 `.desktop-control-row`、`.player-volume*` 等高优先级选择器是否压过 `src/ext/desktopExt.css`。
- `src-tauri/src/`：Rust 宿主层（`lib.rs`、`api/`、`net/`、`media/`、`native_player/`、`lines/`、`source/`、`danmaku/`、`desktop_portrait.rs`、`windows_window.rs` 等）。
- `i18n/packs/`：`zh-CN.json`、`zh-TW.json`、`en.json` 三套基准语言包。

### 2.2 桌面分叉扩展隔离层（22 个扩展文件）

完整设计见 [`docs/fork-extensions.md`](docs/fork-extensions.md)，核心职责分布如下：

| 路径 | 职责 |
| --- | --- |
| [`src/ext/DesktopExtHost.tsx`](src/ext/DesktopExtHost.tsx) | 随桌面壳懒挂载的全局协调器：兼容 `railBucket` / `originBucket` 的多桶路由与独立窗切出/归还（`popFromBucket` 清除原桶残留播放页、`restoreToBucket` 归还原桶）、`useLayoutEffect` 拦截新开视频重定向进已开独立窗或按「非首页默认独立播放」直启独立窗（归还主窗一次性旁路防循环）、跨窗偏好/互动/音量静音双向同步（先 `setVolume` 再 `setMuted`）、主窗音量悬停缓冲与拖拽保活、全局 `I`/`P` 快捷键、下载事件桥与挂载 `<SourceHubModal />` |
| [`src/ext/ExtPlayerWindow.tsx`](src/ext/ExtPlayerWindow.tsx) | 无系统标题栏独立播放窗（`label = "ext-player"`）：完整复用原版播放/弹幕/线路/画质/画面比例/快捷键/提示组件、模块级预探测原生播放能力与 `hg:ext-player-hydrated` 瞬时注水、有界 LRU 缓存与关闭即时卸载媒体树、按 `streamKey` 过滤与 `onPlaying` 复核尺寸的横竖屏转换、有界等比缩放 `--ext-ui-scale`、`{ passive: false }` 统一滚轮切集与跨剧换片引擎、首页续载预取 |
| [`src/ext/DesktopPlayerExtControls.tsx`](src/ext/DesktopPlayerExtControls.tsx) | 主窗播控扩展插槽：快退/快进 5 秒按钮、右侧栏「复制地址」「下载」图标（透传可选画质）、信息显隐与小窗切出按钮、首页独立窗开启期 `z-index: 60` 占位层与底层 `<video>` 同步暂停+静音硬锁、侧栏「源广场」「下载管理」入口与设置页「播放」扩展开关 |
| [`src/ext/miniPlayerStore.ts`](src/ext/miniPlayerStore.ts) | 独立播放窗会话快照、非首页默认独立播放设置（`hghubx_ext_default_standalone_player`）、直启并行的主窗 `api.video`+`api.play` 预取注水、归还旁路标记、跨窗同步协议与首页 `feedVideoIds` / 翻页回调注册表 |
| [`src/ext/MiniPlayerOverlay.tsx`](src/ext/MiniPlayerOverlay.tsx) | 仅用于非 Tauri 浏览器环境的页内浮窗回退 |
| [`src/ext/desktopExt.css`](src/ext/desktopExt.css) | 桌面扩展全量样式：主窗 `container-type: inline-size` 强制单行播控、主/独双窗统一透明背景垂直音量条、独立窗有界缩放与分级隐藏规则、双主题（`--p-*` / `--ios-edge`）下载/移除确认/源广场弹窗样式、隐藏桌面端原版画中画按钮 |
| [`src/ext/videoInfoStore.ts`](src/ext/videoInfoStore.ts) | 控制条与视频文字信息层（`.desktop-video-meta`）解耦状态及跨窗同步 |
| [`src/ext/videoUrl.ts`](src/ext/videoUrl.ts) | 还原本地媒体路由包裹的原始播放地址，统一走单槽 `ACTION_TOAST_SLOT` 复制提示 |
| [`src/ext/DownloadModal.tsx`](src/ext/DownloadModal.tsx)、[`src/ext/downloadStore.ts`](src/ext/downloadStore.ts) | 多集选择（支持 `Shift` 区间）、`SourceSelect` 下载画质选择器、合并开关、状态分色进度条、目录/FFmpeg 设置、参数不一致转码确认与队列移除二次确认弹窗（可选移入系统回收站） |
| [`src/ext/SourceHubModal.tsx`](src/ext/SourceHubModal.tsx)、[`src/ext/sourceHubStore.ts`](src/ext/sourceHubStore.ts) | 桌面侧栏「源广场」弹窗与状态库：目录搜索/筛选/排序、密钥登录、积分解锁确认、本地源语义版本比对、单个安装/更新直接复用上游 `<SourceImportPrompt />`（覆盖原脚本与分组选择）及一键全部更新 |
| [`src/ext/icons.tsx`](src/ext/icons.tsx)、[`src/ext/index.ts`](src/ext/index.ts) | 扩展图标（双三角快进/快退、下载、小窗、源广场等）与统一导出入口 |
| [`src-tauri/src/ext_player.rs`](src-tauri/src/ext_player.rs)、[`src-tauri/capabilities/ext-player.json`](src-tauri/capabilities/ext-player.json) | 独立播放窗与主窗尺寸持久化：全 `async` 命令 + `WINDOW_OP_LOCK`、Windows `WM_SIZING` 锁比例缩放、横/竖/方屏尺寸分桶与中心锚点持久化（`ext_player_state.json`）、同步确认原子 `SetWindowPos` + WebView2 `SetBounds` 重排、主窗预取注水 `ext_player_hydrate_media`、关闭回收 `libmpv`/WebView2/流缓存内存，以及主窗尺寸与最大化状态记忆（`ext_main_window_state.json`，启动居中不记坐标） |
| [`src-tauri/src/downloads/`](src-tauri/src/downloads/mod.rs) | 单队列下载调度与按画质隔离的 `cache/{safe_title}` 分集缓存复用/回收站删除（`mod.rs`，Windows 走 `SHFileOperationW` `FOF_ALLOWUNDO` 绝不彻底删除）、安全网络/Range/CENC 流下载（`stream.rs`）、HLS 变体画质匹配并发拉取与 AES-128 解密（`hls.rs`）、HEVC/MP4 签名探测与无损归一化重基合并、转码至最高规格与总时长区间校验（`merge.rs`） |
| [`src-tauri/src/source_hub.rs`](src-tauri/src/source_hub.rs) | 源广场代理与会话持久化（`ext_source_hub.json`，复用应用代理配置并支持安全重定向），提供 9 个 command（单源支持 `fetch_only` 交由上游 `<SourceImportPrompt />` 导入，批量更新直走上游 `source_resolve_import`） |

### 2.3 上游 14 处 `[fork-ext]` 最小接线点

全部由 [`scripts/check-fork-ext.mjs`](scripts/check-fork-ext.mjs) 自动校验，合并上游产生冲突时只需保留这些带 `[fork-ext]` 标记的接线片段：

1. [`src/main.tsx`](src/main.tsx)：识别 `__HG_EXT_PLAYER_WINDOW__` 挂载独立窗入口。
2. [`src/app/App.tsx`](src/app/App.tsx)：桌面壳挂载 `<DesktopExtHost />`。
3. [`src/app/shell/DesktopChrome.tsx`](src/app/shell/DesktopChrome.tsx)：侧栏挂入 `<DesktopSourceHubRailItem />` 与 `<DesktopDownloadRailItem />`。
4. [`src/features/settings/Settings.tsx`](src/features/settings/Settings.tsx)：在「播放」设置中挂入 `<DesktopExtPlaybackSettings />`。
5. [`src/features/playback/PlayerControls.tsx`](src/features/playback/PlayerControls.tsx)：暴露 `leftExtraControls`、`infoExtraControls`、`extraControls` 三个可选插槽。
6. [`src/features/feed/FeedItemChrome.tsx`](src/features/feed/FeedItemChrome.tsx)：右侧操作栏「点赞」上方挂载 `<DesktopSocialExtButtons />`。
7. [`src/features/feed/FeedPlayerShellChrome.tsx`](src/features/feed/FeedPlayerShellChrome.tsx)：调用 `useDesktopFeedExt`，渲染 `{desktopExtControls.stageOverlay}` 与三组控件插槽（**高频冲突点**，合入上游新按钮时务必双方并存）。
8. [`src/features/feed/Home.tsx`](src/features/feed/Home.tsx)：注册 `registerHomeFeedDeck` 并在独立窗开启期经 `PageCoveredContext` 挂起首页后台播放器。
9. [`src/shared/model/store.tsx`](src/shared/model/store.tsx)：暴露 `popFromBucket` 与 `restoreToBucket` 多桶原子路由操作。
10. [`src/features/playback/Player.tsx`](src/features/playback/Player.tsx)：帖子播放器挂入快退/快进与复制地址按钮，并标记 `.player-pip-btn`。
11. [`src-tauri/src/lib.rs`](src-tauri/src/lib.rs)：引入 `downloads`、`ext_player` 与 `source_hub` 模块、初始化持久化目录与主窗尺寸恢复追踪、注册 command 及退出清理。
12. [`src-tauri/src/native_player/mod.rs`](src-tauri/src/native_player/mod.rs)：按 `window_label` 追踪租约并暴露 `close_for_window`/`close_for_window_blocking` 释放独立窗原生解码器。
13. [`src/shared/i18n/backendKeys.ts`](src/shared/i18n/backendKeys.ts)（及 `i18n/packs/*.json`）：登记后端与扩展语义键。
14. [`.github/workflows/release.yml`](.github/workflows/release.yml)：Windows 便携版命名为 `HGhubX-extensions.exe` / `HGhubX-extensions_${v}_x64_portable.zip`，支持 `tag=ext-v*` 单独发 Windows 扩展版 Release。

---

## 3. 常用命令速查（Windows 分叉日常）

### 本地前置校验（提交前必跑，轻量且不涉及非 Windows 端）

```sh
node scripts/check-fork-ext.mjs
pnpm check:i18n
pnpm check:i18n-packs
node scripts/check-size-budgets.mjs
node scripts/check-doc-links.mjs
node scripts/check-shell-purity.mjs
pnpm build
```

> 仅修改文档（如 `GEMINI.md`、`docs/**`）且不改代码与 `i18n/**` 时，只需运行 `node scripts/check-doc-links.mjs` 与 `node scripts/check-shell-purity.mjs`（CI 会按 `paths-ignore` 自动跳过）。

### 仅触发 Windows 端测试构建（须先获维护者确认）

```sh
gh workflow run release.yml -R bjl101501/HGhubX --ref feat/desktop-fork-extensions -f platforms=windows -f quick=false -f tag=""
```

### 发布 Windows 扩展版 Release（仅维护者明确要求发版时执行）

```sh
gh workflow run release.yml -R bjl101501/HGhubX --ref feat/desktop-fork-extensions -f platforms=windows -f quick=false -f tag="ext-vX.Y.Z"
```
