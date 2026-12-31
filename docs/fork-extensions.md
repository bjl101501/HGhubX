# 桌面端分叉扩展模块与上游同步指南

本仓库基于上游 `HGhubX` 维护，桌面端（Windows / macOS / Linux）新增能力全部隔离在独立目录中，只在宿主入口保留少量带 `// [fork-ext]` 标记的接线点，确保合入上游更新后可快速校验并恢复全部功能。

## 隔离目录与职责

### 前端（`src/ext/`）

- [`src/ext/DesktopExtHost.tsx`](../src/ext/DesktopExtHost.tsx)：随桌面壳懒加载，统一同步页面路由（兼容多桶 `railBucket` 与 `originBucket`）与独立播放窗打开/返回（显式后退退出详情播放页不触发自动开窗；仅在切换侧栏/进入其他浏览页时自动切出，并同步通过 `popFromBucket` 移除原桶残留播放页避免后台双播；点击返回主窗或回到原播放桶时经 `restoreToBucket` 准确回到发起播放的原桶与原位置而非误落到当前浏览页；支持「非首页视频默认使用独立播放器」设置，开启后除首页轮播外点击列表视频直接以独立窗打开且归还主窗时不循环重开；独立播放窗打开期间若在分类、搜索、发现、主页等页面点击其他视频，通过 `useLayoutEffect` 无闪烁拦截并直接改在已打开的独立窗内播放，不关闭独立窗也不离开当前浏览页，并更新归还来源桶；读取图文帖子亦不关闭独立窗；归还/关闭时先同步音量再同步静音，且在首页跨剧切换后归还主窗时自动定位到当前播放作品）、首页推荐列表与翻页信号同步（`hg:ext-player-deck` / `hg:ext-player-need-more`）、跨窗点赞/收藏与偏好（`swipeEp`/`preferHevc`/线路切换/弹幕配置）双向同步、Tauri 跨窗事件、全局 `I` 快捷键与桌面端 `P` 快捷键捕获拦截、视频信息显示状态、下载事件桥以及挂载 `<SourceHubModal />`；非 Tauri 浏览器环境回退挂载页内浮窗。
- [`src/ext/ExtPlayerWindow.tsx`](../src/ext/ExtPlayerWindow.tsx) 与 [`src/ext/miniPlayerStore.ts`](../src/ext/miniPlayerStore.ts)：桌面端使用无系统标题栏的独立顶层窗口（label `ext-player`，`decorations(false)` + `<ResizeHandles />`，可从顶部覆盖层或画面任意拖拽移动），完整复用原版播放、弹幕、画质、线路、画面适应与快捷键组件，支持从列表直启独立窗并按实际 `videoWidth × videoHeight`（校验 `streamKey` 并在 `onPlaying` 二次复核）可靠触发横竖屏转换；列表直启时立即弹出窗口（`deferReveal: false`）并在 WebView2 冷启动的同时由主窗并行预取 `api.video` + `api.play` 经 `ext_player_hydrate_media` / `hg:ext-player-hydrated` 瞬时注入，模块加载期提前执行 `probeNativeCapabilities()` 并于独立窗内换片同样并行拉取详情与播放地址，大幅降低冷启与切集延迟；挂载播放前完成原生能力探测防 `hls.js` + Worker 闪建闪毁、详情与流缓存启用有界 LRU 并在关闭/归还时立即卸载媒体树清空缓存；竖屏模式自动将弹幕入口收入「更多」菜单、将「上下划切集」开关移至控制条可见位置，且长画质文案左对齐右省略不截断中间字符；主窗处于暂停状态时切换导航页不会误切出独立窗或自动起播；支持有界 `--ext-ui-scale` 单行自适应缩放、透明背景垂直音量浮层与统一滚轮/方向键切集换剧引擎。[`src/ext/MiniPlayerOverlay.tsx`](../src/ext/MiniPlayerOverlay.tsx) 仅作为非 Tauri 浏览器测试环境的回退实现。
- [`src/ext/videoInfoStore.ts`](../src/ext/videoInfoStore.ts) 与 [`src/ext/desktopExt.css`](../src/ext/desktopExt.css)：把底部控制条与视频文字信息层（`.desktop-video-meta`）解耦并跨窗同步，默认显示文字信息，可通过快捷键按钮旁的视频信息按钮或 `I` 键独立切换显隐；在桌面端隐藏上游原版画中画按钮，保留移动端不受影响；提供主窗单行控制栏、主/独双窗统一透明背景垂直音量条、侧栏扩展区分割线（`.ext-nav-divider`）、以及适配深/浅双主题（`--p-*` / `--ios-edge`）的下载弹窗、转码确认弹窗、移除确认弹窗与 3 列源广场弹窗样式。
- [`src/ext/videoUrl.ts`](../src/ext/videoUrl.ts)：解析并还原本地媒体路由包裹的原始播放地址，提供一键复制视频地址动作并通过统一 `ACTION_TOAST_SLOT` 仅弹出单条反馈提示（独立窗口经 `silent` 走本窗提示）。
- [`src/ext/DownloadModal.tsx`](../src/ext/DownloadModal.tsx) 与 [`src/ext/downloadStore.ts`](../src/ext/downloadStore.ts)：多集选择（支持 `Shift` 连选区间）、下载画质选择器（`SourceSelect`，按「最高画质 / 指定画质 / HEVC / 标准 / 最低画质」统一约束所选分集）、合并开关、状态分色进度条、分集范围提示、独立「下载设置」标签页、分集参数不一致时的「统一转换至最高规格再合并」二次确认弹窗（展示具体流差异摘要）、队列移除二次确认弹窗（支持勾选同时将本地已下载产物移入系统回收站，永不彻底删除）与定位文件夹。
- [`src/ext/SourceHubModal.tsx`](../src/ext/SourceHubModal.tsx) 与 [`src/ext/sourceHubStore.ts`](../src/ext/sourceHubStore.ts)：桌面侧栏独立「源广场」弹窗（3 列响应式卡片布局），按站方真实结构提供「全部 / 可更新 / 已安装 / 收藏夹 / 已购」视图、可折叠「筛选」面板（只看/排除、解锁状态、源属性、主题标签与 4 种排序）与「消息中心」（分类未读筛选与点击跳转）；仅在每次打开源广场时自动刷新一次，后台不定时轮询，按每次刷新结果比对本地源版本；单个安装/更新/重装直接复用上游 `<SourceImportPrompt />`（完整继承覆盖原脚本、分组保留与 `<SourceGroupPicker />` 选择、预览校验），「一键全部更新」直走上游 `source_resolve_import` 管线，并提供「站点验证」入口。
- [`src/ext/DesktopPlayerExtControls.tsx`](../src/ext/DesktopPlayerExtControls.tsx)：提供快退/快进 5 秒按钮、右侧栏「复制视频地址」「下载视频」图标（透传当前视频可选画质列表）、视频信息显隐与小窗切出按钮、主窗底层 `<video>` 静音暂停硬锁与首页占位层，并向侧栏提供带清晰分割线的 `<DesktopSourceHubRailItem />` 与 `<DesktopDownloadRailItem />`、向设置页提供 `<DesktopExtPlaybackSettings />`。

### 后端（`src-tauri/src/downloads/`、`src-tauri/src/ext_player.rs`、`src-tauri/src/source_hub.rs` 与 `src-tauri/capabilities/ext-player.json`）

- [`src-tauri/src/ext_player.rs`](../src-tauri/src/ext_player.rs) 与 [`src-tauri/capabilities/ext-player.json`](../src-tauri/capabilities/ext-player.json)：无标题栏独立顶层播放窗生命周期、最小内宽 `380px`、Windows `WM_SIZING` 锁比例缩放、按横/竖/方屏分桶持久化记忆用户尺寸与中心锚点（严格区分横竖桶防止尺寸串桶）、横竖屏切换时比对窗口实时 `inner_size()` 并在 Windows 侧以同步确认的原子 `SetWindowPos` 联同 WebView2 `SetBounds` 同步更新（避免偶发横屏无法切回竖屏）、主窗并行预取注水命令 `ext_player_hydrate_media`、全命令 `async` 化防 WebView2 重入死锁、关闭/归还时主动释放 `ext-player` 原生 `libmpv` 租约与流缓存并以 WebView2 `SetIsVisible(false)` + `LOW` 内存目标 + `about:blank` + `SetProcessWorkingSetSize` 回收内存；同时持久化记忆桌面主窗口尺寸与最大化状态（`ext_main_window_state.json`，启动居中恢复、不记坐标，自动忽略最小化/全屏及竖屏停靠/小窗临时尺寸）。
- [`src-tauri/src/downloads/mod.rs`](../src-tauri/src/downloads/mod.rs)：单队列任务调度、按所选画质策略统一解析各集播放地址与 HLS 清晰度变体、按作品标题与画质作用域隔离命名的 `cache/{title}/...` 稳定分集缓存目录（同画质不同集数子集自动复用已缓存分集不重复下载，避免不同画质混并，且所有合并/归一化/转码临时文件均收口于缓存目录内）、可配置「保留分集缓存」、参数不一致时挂起为 `awaitingTranscode` 并通过 `download_confirm_transcode` 执行转码或保留分集、移除任务时经系统回收站安全删除本地产物（Windows `SHFileOperationW` `FOF_ALLOWUNDO`、macOS Finder、Linux `gio trash`/FreeDesktop Trash，绝不回退彻底删除）以及 9 个 Tauri command。
- [`src-tauri/src/downloads/stream.rs`](../src-tauri/src/downloads/stream.rs)：遵循严格网络策略与安全校验的 HTTP 下载器（含重定向校验、断点 Range 续传、字节流解密管线与本地 MP4 CENC 解密）。
- [`src-tauri/src/downloads/hls.rs`](../src-tauri/src/downloads/hls.rs)：HLS 主列表与音轨解析（按画质策略稳定匹配清晰度变体而非始终盲选最高码率）、并发分片拉取、RFC 8216 AES-128 解密、`#EXT-X-MAP` 初始化段处理与 MPEG-TS 188 字节同步边界对齐。
- [`src-tauri/src/downloads/merge.rs`](../src-tauri/src/downloads/merge.rs)：支持自定义 FFmpeg 路径与本机自动检测；所有 FFmpeg 子进程经 `run_cancellable_ffmpeg` 执行并在取消时立即 `kill()` 终止进程、所有合并与转码中间文件全部放入作品缓存目录；对 MP4/fMP4（尤其是 HEVC）先探测 `timescale`/`stsd`/编解码/分辨率/帧率与音频参数，参数兼容时无损 concat 或 Annex-B/90kHz 归一化重基后再封装（禁用 MP4 `-fflags +genpts` 并加 `-tag:v hvc1`）；当分集参数不一致或无损拼接失败且存在 FFmpeg 时，生成目标最高规格 `TranscodePlan`（附具体差异详情）询问用户是否将低质量分集向最高质量转换后再合并，转码优先选用 GPU 硬件编码器（`nvenc` / `qsv` / `amf` / `videotoolbox`）并在运行报错时自动回退至 CPU（`libx265` / `libx264`）；纯 Rust fMP4 合并归零 `mvhd`/`tkhd`/`mdhd`/`mehd` 时长并单调钳制 `tfdt`；合并后统一做容器与总时长合理区间校验。
- [`src-tauri/src/source_hub.rs`](../src-tauri/src/source_hub.rs)：源广场后端代理与会话持久化（复用应用代理配置，解析对象形态 `capabilities` 与秒级 Unix 时间戳，安全落盘 `ext_source_hub.json` 不向渲染层暴露会话 Cookie）；包下载支持最多 5 跳 HTTPS 安全重定向（跟随站方 302 跳转至对象存储并在跨源跳转时剥离 `Cookie`/`Origin`/`Referer`）；`source_hub_install` 支持 `fetch_only` 拉取原文交由前端 `<SourceImportPrompt />` 统一导入，批量更新模式则直接复用上游 `source_resolve_import`（传入 `AppHandle`）；「站点验证」复用持久化 WebView 会话与 Cookie 仅在退出登录时清理，提供 `source_hub_catalog`、`source_hub_status`、`source_hub_login`、`source_hub_logout`、`source_hub_install`、`source_hub_unlock`、`source_hub_library_patch`、`source_hub_inbox`、`source_hub_verify` 9 个 command。

## 上游接线点清单（全部标注 `[fork-ext]`）

以下 14 个宿主文件仅包含极少挂钩代码（且未改动 `Feed.tsx` 等行数预算紧张的核心文件）：

1. [`src/main.tsx`](../src/main.tsx)：检测 `window.__HG_EXT_PLAYER_WINDOW__`（及 Tauri `currentWindow.label === "ext-player"` 兜底）并以轻量根节点挂载 `<ExtPlayerWindow />`。
2. [`src/app/App.tsx`](../src/app/App.tsx)：在 `DesktopShell` 中懒挂载 `<DesktopExtHost />`。
3. [`src/app/shell/DesktopChrome.tsx`](../src/app/shell/DesktopChrome.tsx)：在桌面侧栏加入 `<DesktopSourceHubRailItem />` 与 `<DesktopDownloadRailItem />`。
4. [`src/features/settings/Settings.tsx`](../src/features/settings/Settings.tsx)：在「播放」设置分组中挂载 `<DesktopExtPlaybackSettings />`。
5. [`src/features/playback/PlayerControls.tsx`](../src/features/playback/PlayerControls.tsx)：新增可选 prop `leftExtraControls?: ReactNode`（播放/暂停后）、`infoExtraControls?: ReactNode`（快捷键按钮旁）、`extraControls?: ReactNode`（全屏按钮旁）、`keepSwipeOutsideMore?: boolean` 与 `moveDanmakuToMore?: boolean`，并用 `.player-quality-label` 包裹画质文案防居中截断。
6. [`src/features/feed/FeedItemChrome.tsx`](../src/features/feed/FeedItemChrome.tsx)：在桌面右侧操作栏「点赞」上方挂载 `<DesktopSocialExtButtons />`。
7. [`src/features/feed/FeedPlayerShellChrome.tsx`](../src/features/feed/FeedPlayerShellChrome.tsx)：调用 `useDesktopFeedExt`，渲染首页小窗占位层 `stageOverlay` 并向 `PlayerControls` 传入左、信息区与右侧扩展插槽。
8. [`src/features/feed/Home.tsx`](../src/features/feed/Home.tsx)：注册首页推荐列表与后台翻页回调（`registerHomeFeedDeck`），并在独立播放窗开启期间通过 `PageCoveredContext` 挂起首页后台播放器避免重复解码。
9. [`src/shared/model/store.tsx`](../src/shared/model/store.tsx)：暴露 `popFromBucket` 与 `restoreToBucket` 两个多桶导航原子操作，供独立播放窗清理原桶残留页与准确归还原来源桶。
10. [`src/features/playback/Player.tsx`](../src/features/playback/Player.tsx)：在桌面端帖子播放器动作栏渲染 `<DesktopInlineSeekButtons />` 与 `<DesktopInlineCopyUrlButton url={src} />`，并为内联画中画按钮标记 `player-pip-btn` 供桌面端统一隐藏。
11. [`src-tauri/src/lib.rs`](../src-tauri/src/lib.rs)：引入 `mod downloads;`、`mod ext_player;` 与 `mod source_hub;`、启动调用 `downloads::bind(&dir)`、`source_hub::bind(&dir)` 与 `ext_player::restore_and_track_main_window(app.handle())`、注册下载/独立播放窗/源广场 command、窗口关闭与退出调用 `downloads::cancel_all()` 及 `ext_player::close_if_open(...)`。
12. [`src-tauri/src/native_player/mod.rs`](../src-tauri/src/native_player/mod.rs)（配套 `mpv.rs`/`mpv/render.rs` 与 `transport.ts`）：按 `window_label` 追踪原生播放器租约并提供 `close_for_window`/`close_for_window_blocking`，配合有界 `libmpv` 缓存与 WebGL 上下文显式释放，防止独立窗内存驻留泄漏。
13. [`src/shared/i18n/backendKeys.ts`](../src/shared/i18n/backendKeys.ts) 与 `i18n/packs/{zh-CN,zh-TW,en}.json`：登记 `error.extDownload*`、`error.extPlayerUnavailable`、`error.extSourceHub*` 与 `ext.*` 语义键。
14. [`.github/workflows/release.yml`](../.github/workflows/release.yml)：将 Windows 便携版可执行文件与压缩包命名为 `HGhubX-extensions.exe` 与 `HGhubX-extensions_${v}_x64_portable.zip`（保持安装版命名不变以兼容更新器），并支持手动触发 `platforms=windows` + `quick=false` + `tag=ext-v*` 直接发布 Windows 扩展版 GitHub Release。

## 跟进上游更新的标准流程

每次从上游合入更新（`git merge upstream/main` 或 `git rebase upstream/main`）后，若上述 12 个文件发生冲突，只需保留各自文件内带 `[fork-ext]` 标记的接线片段，然后依次运行以下命令校验：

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
