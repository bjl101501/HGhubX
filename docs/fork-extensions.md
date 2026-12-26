# 桌面端分叉扩展模块与上游同步指南

本仓库基于上游 `HGhubX` 维护，桌面端（Windows / macOS / Linux）新增能力全部隔离在独立目录中，只在宿主入口保留少量带 `// [fork-ext]` 标记的接线点，确保合入上游更新后可快速校验并恢复全部功能。

## 隔离目录与职责

### 前端（`src/ext/`）

- [`src/ext/DesktopExtHost.tsx`](../src/ext/DesktopExtHost.tsx)：随桌面壳懒加载，统一同步页面路由与独立播放窗打开/返回（显式后退退出详情播放页不触发自动开窗；仅在切换侧栏/进入其他浏览页时自动切出；独立播放窗打开期间若在分类、搜索、发现、主页等页面点击其他视频，通过 `useLayoutEffect` 无闪烁拦截并直接改在已打开的独立窗内播放，不关闭独立窗也不离开当前浏览页，并更新归还来源页；读取图文帖子亦不关闭独立窗；归还/关闭时先同步音量再同步静音，且在首页跨剧切换后归还主窗时自动定位到当前播放作品）、首页推荐列表与翻页信号同步（`hg:ext-player-deck` / `hg:ext-player-need-more`）、跨窗点赞/收藏与偏好（`swipeEp`/`preferHevc`/线路切换/弹幕配置）双向同步、Tauri 跨窗事件、全局 `I` 快捷键与桌面端 `P` 快捷键捕获拦截（在桌面端以独立小窗替代上游缩小主窗画中画）、视频信息显示状态与下载事件桥；非 Tauri 浏览器环境回退挂载页内浮窗。
- [`src/ext/ExtPlayerWindow.tsx`](../src/ext/ExtPlayerWindow.tsx) 与 [`src/ext/miniPlayerStore.ts`](../src/ext/miniPlayerStore.ts)：桌面端使用无系统标题栏的独立顶层窗口（label `ext-player`，`decorations(false)` + `<ResizeHandles />`，可从顶部覆盖层或画面任意拖拽移动），完整复用原版 `<VideoSurface>`、`<PlayerControls>`、`<PlaybackLock>`、`<BufferingIndicator>`、`<ToastHost>`、`useFsIdle`、`useVideoFit`、`usePlaybackQuality`、`useQuickLines`、`useDanmakuSession`、`DanmakuQuickPanel`、`KeyboardShortcutsModal` 以及原版 `.desktop-context-header` / `.desktop-video-meta` / `.desktop-social`（含画面适应/铺满/拉伸切换、分集标题跟随、弹幕渲染与开关/搜索/样式面板、上下箭头、复制地址、下载、点赞/计数、收藏/计数、滚轮切集开关、画质切换、内联线路测速切换与快捷键帮助，置顶态沿用原版实心 `IPinF` / 空心 `IPin` 图标，支持 `P` 键快捷归还主窗）；所有播控栏、右侧栏、顶栏、信息层与弹层随窗口宽高经水平受限的有界 `--ext-ui-scale`（`[0.78, 1.22]`，`min(vw/900, vh/520)`）等比例自适应缩放，标题/信息字号保底可读且圆形按钮严格锁定 1:1 不变形，底栏强制单行不换行并在 `800px` / `620px` / `500px` 分级渐隐次要控件与分隔线，最小视口宽度 `380px` 与原版竖屏贴靠对齐；音量滑块在横/竖屏与主窗统一改为静音按钮正上方的透明背景垂直浮层（不遮挡画面、附阴影保可读），屏蔽静音按钮 `data-tooltip` 避免遮挡，附带无间隙悬停桥、260ms 离开缓冲及拖拽保活，不引起控制栏移位；移出窗口自动隐藏控件并在移入、移动或按键时立即恢复；复刻原版 `useFeedViewport.ts` `{ passive: false }` 统一滚轮与方向键步进引擎（开启切集时切集并在非全屏集数边界自动跨剧，关闭切集时直接滚轮/方向键/按钮换剧，并自动触发首页翻页续载、乐观取消过期请求与下一集/下一部预取），响应主窗 `hg:ext-player-load-video` 就地切播新作品并自动按新视频宽高比调整窗口。[`src/ext/MiniPlayerOverlay.tsx`](../src/ext/MiniPlayerOverlay.tsx) 仅作为非 Tauri 浏览器测试环境的回退实现。
- [`src/ext/videoInfoStore.ts`](../src/ext/videoInfoStore.ts) 与 [`src/ext/desktopExt.css`](../src/ext/desktopExt.css)：把底部控制条与视频文字信息层（`.desktop-video-meta`）解耦并跨窗同步，默认显示文字信息，可通过快捷键按钮旁的视频信息按钮（启用态沿用原版浅蓝 `.is-on`）或 `I` 键独立切换显隐；在桌面端通过 `.win-root .player-pip-btn` 隐藏上游原版画中画按钮（保留移动端画中画不受影响），只保留独立小窗入口；为主窗提供 `container-type: inline-size` 单行不换行控制栏（适配窗口缩放与右侧停靠栏展开），并为主窗与独立播放窗提供统一透明背景垂直音量滑块、有界 `--ext-ui-scale` 单行自适应缩放、1:1 圆形按钮与字号保底，以及适配深/浅双主题（`--p-*` / `--ios-edge`）的下载弹窗样式。
- [`src/ext/videoUrl.ts`](../src/ext/videoUrl.ts)：解析并还原本地媒体路由包裹的原始播放地址，提供一键复制视频地址动作并通过统一 `ACTION_TOAST_SLOT` 仅弹出单条反馈提示（独立窗口经 `silent` 走本窗提示）。
- [`src/ext/DownloadModal.tsx`](../src/ext/DownloadModal.tsx) 与 [`src/ext/downloadStore.ts`](../src/ext/downloadStore.ts)：多集选择（支持 `Shift` 连选区间，遵循深/浅双主题语义色）、合并开关、状态分色进度条（进行中蓝色与百分比、合并琥珀色、完成绿色、失败红色）、分集范围提示、独立「下载设置」标签页（保存目录、固定分集缓存目录与一键打开、默认开启的「保留分集缓存」开关、自定义 FFmpeg 目录/路径与重新检测、无 FFmpeg 下载安装指南及使用/不使用 FFmpeg 区别说明）与定位文件夹弹窗。
- [`src/ext/DesktopPlayerExtControls.tsx`](../src/ext/DesktopPlayerExtControls.tsx)：在播放/暂停后提供双三角快退/快进 5 秒按钮（同时复用于独立播放窗与帖子播放器）；在右侧操作栏「点赞」上方提供纯图标「复制视频地址」「下载视频」按钮（悬停显示提示，与点赞收藏保持视觉统一）；在「快捷键」按钮旁提供「视频信息开关」、在「全屏」按钮旁提供「小窗播放」按钮（均采用原版 `.is-on` 启用态配色，支持 `P` 快捷键并在切出前自动退出冲突的竖屏贴靠或上游画中画态）；独立播放窗开启期间在主窗底层 `<video>` 上通过同步 `useLayoutEffect` 施加暂停+静音硬锁（拦截 `play`/`playing`/`canplay`/`loadeddata`/`volumechange`）并在首页渲染 `z-index: 60` 且拦截滚轮/点击的「正在使用小窗播放」占位卡片，彻底防止关闭切集或后台事件导致主窗偷播与串音；非首页播放页点击小窗后自动返回进入播放前的上一页，归还主窗时单次不重入 seek 恢复进度并按需定位到独立窗当前播放作品；同时向侧栏提供「下载管理」入口。

### 后端（`src-tauri/src/downloads/`、`src-tauri/src/ext_player.rs` 与 `src-tauri/capabilities/ext-player.json`）

- [`src-tauri/src/ext_player.rs`](../src-tauri/src/ext_player.rs) 与 [`src-tauri/capabilities/ext-player.json`](../src-tauri/capabilities/ext-player.json)：无标题栏独立顶层播放窗生命周期、最小内宽 `380px`（与 `desktop_portrait.rs` 对齐）、Windows `WM_SIZING` 按视频比例锁比缩放（及非 Windows 防抖回正）、按横/竖/方屏分桶持久化记忆用户拉伸尺寸与位置中心锚点（`ext_player_state.json`，同时记录物理中心 `lastCenterX`/`lastCenterY`、物理坐标与工作区相对比例 `lastXRatio`/`lastYRatio`）；横竖屏或不同比例视频切换及重新开窗时，统一以用户上次定位的窗口中心为锚点计算新位置并严格钳制在当前显示器工作区内（Windows 侧通过单次原子 `SetWindowPos` 同步位移与缩放消除跳变与越界，程序化调整期间经 `380ms` 稳定保护窗保留用户锚点，切回原方向自动回到用户调整位置）；主窗外停靠定位、多显示器坐标校验、跨窗播放状态实时同步（含 `sourceId`/`canDanmaku`、`feedVideoIds`、跨剧 `videoId`/`title`/`originKind` 与最小化时 `reveal` 唤醒）及无痛归还主窗（全命令 `async` 化配合 `WINDOW_OP_LOCK` 串行与 `spawn_blocking` 异步执行，避免 Windows WebView2 主线程重入死锁；归还与关闭时立即 `hide()` 切焦点并延迟 `150ms` 校验代次后异步 `destroy()` 以消除切回主窗卡顿；非桌面平台编译为空操作桩）。
- [`src-tauri/src/downloads/mod.rs`](../src-tauri/src/downloads/mod.rs)：单队列任务调度、分集播放地址懒解析、集数范围文件命名（如 `标题 第1-10集`、`标题 第1-3,5集`）、下载目录下固定 `cache/` 分集缓存文件夹与可配置「保留分集缓存」（默认开启不自动删除）、自定义 FFmpeg 目录与历史持久化、完成后按实际落盘产物回写体积，以及 8 个 Tauri command（`download_start`、`download_cancel`、`download_list`、`download_remove`、`download_reveal`、`download_open_cache_dir`、`download_settings_get`、`download_settings_set`）。
- [`src-tauri/src/downloads/stream.rs`](../src-tauri/src/downloads/stream.rs)：遵循严格网络策略与安全校验的 HTTP 下载器（含重定向校验、Referer/无 Referer 回退、公共 DNS 回退、断点 Range 续传、字节流解密管线与本地 MP4 CENC 解密）。
- [`src-tauri/src/downloads/hls.rs`](../src-tauri/src/downloads/hls.rs)：HLS 主列表与音轨解析、并发分片拉取、RFC 8216 AES-128 解密、`#EXT-X-MAP` 初始化段处理、MPEG-TS 分片 188 字节同步边界对齐与按序流式落盘。
- [`src-tauri/src/downloads/merge.rs`](../src-tauri/src/downloads/merge.rs)：支持自定义 FFmpeg 目录/可执行路径与本机自动检测；FFmpeg `concat` 失败或触发截断校验时自动回退至内置同步 TS 重基 + FFmpeg 封装或纯 Rust 无损合并器（带逐字节 `0x47` 同步重锁与有符号 33-bit 时间戳重基的 MPEG-TS 合并、严格 box 完整遍历与 timescale 校验的 fMP4 / 标准 MP4 合并）；所有合并路径均强制执行产物容器结构与体积完整性校验，异常截断时拒绝伪报成功并自动保留完整分集文件夹。

## 上游接线点清单（全部标注 `[fork-ext]`）

以下 11 个宿主文件仅包含极少挂钩代码（且未改动 `Feed.tsx` 等行数预算紧张的核心文件）：

1. [`src/main.tsx`](../src/main.tsx)：检测 `window.__HG_EXT_PLAYER_WINDOW__`（及 Tauri `currentWindow.label === "ext-player"` 兜底）并以轻量根节点挂载 `<ExtPlayerWindow />`。
2. [`src/app/App.tsx`](../src/app/App.tsx)：在 `DesktopShell` 中懒挂载 `<DesktopExtHost />`。
3. [`src/app/shell/DesktopChrome.tsx`](../src/app/shell/DesktopChrome.tsx)：在桌面侧栏加入 `<DesktopDownloadRailItem />`。
4. [`src/features/playback/PlayerControls.tsx`](../src/features/playback/PlayerControls.tsx)：新增可选 prop `leftExtraControls?: ReactNode`（播放/暂停后）、`infoExtraControls?: ReactNode`（快捷键按钮旁）与 `extraControls?: ReactNode`（全屏按钮旁）。
5. [`src/features/feed/FeedItemChrome.tsx`](../src/features/feed/FeedItemChrome.tsx)：在桌面右侧操作栏「点赞」上方挂载 `<DesktopSocialExtButtons />`。
6. [`src/features/feed/FeedPlayerShellChrome.tsx`](../src/features/feed/FeedPlayerShellChrome.tsx)：调用 `useDesktopFeedExt`，渲染首页小窗占位层 `stageOverlay` 并向 `PlayerControls` 传入左、信息区与右侧扩展插槽。
7. [`src/features/feed/Home.tsx`](../src/features/feed/Home.tsx)：注册首页推荐列表与后台翻页回调（`registerHomeFeedDeck`），供独立播放窗在首页轮播场景下滚轮换剧与自动续载下一页。
8. [`src/features/playback/Player.tsx`](../src/features/playback/Player.tsx)：在桌面端帖子播放器动作栏渲染 `<DesktopInlineSeekButtons />` 与 `<DesktopInlineCopyUrlButton url={src} />`，并为内联画中画按钮标记 `player-pip-btn` 供桌面端统一隐藏。
9. [`src-tauri/src/lib.rs`](../src-tauri/src/lib.rs)：引入 `mod downloads;` 与 `mod ext_player;`、启动调用 `downloads::bind(&dir)`、注册下载及独立播放窗 command、窗口关闭与退出调用 `downloads::cancel_all()` 及 `ext_player::close_if_open(...)`。
10. [`src/shared/i18n/backendKeys.ts`](../src/shared/i18n/backendKeys.ts) 与 `i18n/packs/{zh-CN,zh-TW,en}.json`：登记 `error.extDownload*`、`error.extPlayerUnavailable` 与 `ext.*` 语义键。
11. [`.github/workflows/release.yml`](../.github/workflows/release.yml)：将 Windows 便携版可执行文件与压缩包命名为 `HGhubX-extensions.exe` 与 `HGhubX-extensions_${v}_x64_portable.zip`（保持安装版命名不变以兼容更新器），并支持手动触发 `platforms=windows` + `quick=false` + `tag=ext-v*` 直接发布 Windows 扩展版 GitHub Release。

## 跟进上游更新的标准流程

每次从上游合入更新（`git merge upstream/main` 或 `git rebase upstream/main`）后，若上述 11 个文件发生冲突，只需保留各自文件内带 `[fork-ext]` 标记的接线片段，然后依次运行以下命令校验：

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
