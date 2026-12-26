# GEMINI.md · HGhubX 桌面扩展分支协作指南

本文件面向在此仓库开启新对话的 AI 助手与维护者，补充上游规范 [`AGENTS.md`](AGENTS.md)，聚焦本分叉分支（`feat/desktop-fork-extensions`）的项目结构、隔离边界、维护者工作流约束以及已踩过的实战坑与教训。

> 开始修改代码前，请同时遵守 [`AGENTS.md`](AGENTS.md) 中的核心不变量（含纯壳边界、语义键 i18n、提交/PR 格式、禁止未授权合并 `main` 等），并优先核对 [`docs/fork-extensions.md`](docs/fork-extensions.md) 与 [`docs/lessons.md`](docs/lessons.md)。

---

## 1. 分支定位与维护者硬性规则（新对话必读）

- **仓库与分支**：`bjl101501/HGhubX`，工作分支 `feat/desktop-fork-extensions`（当前已同步至上游 `v3.10.0`，对应 PR `#1` 目标分支 `main`）。
- **核心目标**：在不破坏上游代码结构与行数预算的前提下，为桌面端（重点是 Windows）维护隔离式扩展能力（无边框独立播放窗、多集下载与无损合并、视频信息显隐解耦、一键复制视频地址、主窗单行播控与透明音量条等）。

以下规则在后续对话中**无条件生效**：

1. **Windows 专属验证与构建**：除非维护者明确要求，否则**只验证和构建 Windows 端**；不要运行或触发 TV（`make test-tv` / `test-tv-remote`）、Android、iOS、macOS、Linux、HarmonyOS 或 Apple 工作流校验与打包（本仓已在 GitHub Actions 侧禁用 `TV CI` 与 `TV Release`）。
2. **UI 改动必须附带真实截图，且不得用纯黑背景**：
   - 修改任何界面、样式或交互布局后，必须使用真实构建产物（`dist/`）在无头 Chrome 中截图实测，并用读图工具自查后再交给维护者预览；
   - 播放器画面必须铺设**彩色、含明暗与亮线对比的风景/示例图片**，严禁使用纯黑背景截图（纯黑底无法分辨透明控件边界、阴影与可读性）；
   - 截图须覆盖关键组合：主窗常规宽度（如 `1024×720`）、主窗窄屏 + 展开右侧选集栏（`900×680`）、独立播放窗竖屏（如 `420×747`）与横屏（如 `960×540`）。
3. **严禁自动推送、自动构建或自动发布**：
   - UI / 视觉类改动默认仅保留在本地工作区，待维护者看过截图并明确确认后，再执行 `git commit`、`git push` 并手动触发仅 Windows 的 Actions 构建；
   - 未获维护者明确指令，禁止合并 `main`、禁止打 `v*` / `ext-v*` tag 或发布 Release。
4. **保持扩展隔离，严禁突破预算与纯壳边界**：
   - 新增逻辑优先写在 `src/ext/`、`src-tauri/src/ext_player.rs`、`src-tauri/src/downloads/`，不要修改行数预算已满的上游文件（[`tools/size-budgets.json`](tools/size-budgets.json) 中 `src/features/feed/Feed.tsx` 为 `531/531`）；
   - 所有用户可见文案走 `i18n/packs/{zh-CN,zh-TW,en}.json` 语义键（Rust 后端键同步登记到 [`src/shared/i18n/backendKeys.ts`](src/shared/i18n/backendKeys.ts)）；
   - 严禁在代码、脚本或文档中出现任何具体外部站点域名、slug、密钥或私有规则（由 [`scripts/check-shell-purity.mjs`](scripts/check-shell-purity.mjs) 守护）。

---

## 2. 项目结构分析

### 2.1 上游基座速览

详细分层与依赖方向见 [`AGENTS.md`](AGENTS.md) 与 [`docs/architecture.md`](docs/architecture.md)，日常与桌面扩展交互最密切的目录如下：

- `src/app/`：应用装配、页栈与桌面壳（`App.tsx`、`AcceptedApp.tsx`、`shell/DesktopChrome.tsx`）。
- `src/features/feed/`：首页推荐流与播放器外壳（`Home.tsx`、`Feed.tsx`、`FeedPlayerShellChrome.tsx`、`FeedItemChrome.tsx`、`useFeedViewport.ts`、`fsIdle.ts`、`Panels.tsx`）。
- `src/features/playback/`：核心播放控件与媒体层（`VideoSurface.tsx`、`PlayerControls.tsx`、`Player.tsx`、`VideoFitButton.tsx`、`PlaybackLock.tsx`、`BufferingIndicator.tsx`）。
- `src/features/danmaku/`：弹幕渲染、匹配与快捷面板（独立播放窗直接复用 `useDanmakuSession`、`DanmakuQuickPanel`）。
- `src/shared/`：全局状态（`model/store.tsx`）、IPC 封装（`api/`）、多语言（`i18n/`）、公共弹层与提示（`ui/ui.tsx` 的 `ToastHost` 与 `ACTION_TOAST_SLOT`）。
- `src/index.css` 与 `src/styles/`：上游全局样式与主题变量（`--p-*`、`--ios-edge` 等）。**注意**：上游发版常修改 `src/index.css` 中的 `.desktop-control-row`、`.player-volume*` 等选择器优先级，合并上游后需立即检查是否压过 `src/ext/desktopExt.css`。
- `src-tauri/src/`：Rust 宿主层（`lib.rs`、`api/`、`net/`、`media/`、`lines/`、`source/`、`danmaku/`、`desktop_portrait.rs`、`windows_window.rs` 等）。
- `i18n/packs/`：`zh-CN.json`、`zh-TW.json`、`en.json` 三套基准语言包。

### 2.2 桌面分叉扩展隔离层（19 个扩展文件）

完整设计见 [`docs/fork-extensions.md`](docs/fork-extensions.md)，核心职责分布如下：

| 路径 | 职责 |
| --- | --- |
| [`src/ext/DesktopExtHost.tsx`](src/ext/DesktopExtHost.tsx) | 随桌面壳懒挂载的全局协调器：路由与独立窗切出/归还、`useLayoutEffect` 拦截新开视频重定向进已开独立窗、跨窗偏好/互动/音量静音双向同步、主窗音量悬停离开缓冲与拖拽保活、全局 `I`/`P` 快捷键、下载事件桥 |
| [`src/ext/ExtPlayerWindow.tsx`](src/ext/ExtPlayerWindow.tsx) | 无系统标题栏独立播放窗（`label = "ext-player"`）：完整复用原版播放/弹幕/线路/画质/画面比例/快捷键/提示组件、有界等比缩放 `--ext-ui-scale`、`{ passive: false }` 统一滚轮切集与跨剧换片引擎、首页续载预取、原版样式 `ToastHost` |
| [`src/ext/DesktopPlayerExtControls.tsx`](src/ext/DesktopPlayerExtControls.tsx) | 主窗播控扩展插槽：快退/快进 5 秒按钮、右侧栏「复制地址」「下载」图标、信息显隐按钮、小窗切出按钮、首页独立窗开启期 `z-index: 60` 占位层与底层 `<video>` 同步暂停+静音硬锁、侧栏「下载管理」入口 |
| [`src/ext/miniPlayerStore.ts`](src/ext/miniPlayerStore.ts) | 独立播放窗会话快照、跨窗同步事件协议与首页 `feedVideoIds` / 翻页回调注册表 |
| [`src/ext/MiniPlayerOverlay.tsx`](src/ext/MiniPlayerOverlay.tsx) | 仅用于非 Tauri 浏览器环境的页内浮窗回退 |
| [`src/ext/desktopExt.css`](src/ext/desktopExt.css) | 桌面扩展全量样式：主窗 `container-type: inline-size` 强制单行播控、主/独双窗统一透明垂直音量条、独立窗有界缩放与分级隐藏规则、双主题下载弹窗样式、隐藏桌面端原版画中画按钮 |
| [`src/ext/videoInfoStore.ts`](src/ext/videoInfoStore.ts) | 控制条与视频文字信息层（`.desktop-video-meta`）解耦状态及跨窗同步 |
| [`src/ext/videoUrl.ts`](src/ext/videoUrl.ts) | 还原本地媒体路由包裹的原始播放地址，统一走单槽 `ACTION_TOAST_SLOT` 复制提示 |
| [`src/ext/DownloadModal.tsx`](src/ext/DownloadModal.tsx)、[`src/ext/downloadStore.ts`](src/ext/downloadStore.ts) | 多集选择（支持 `Shift` 区间）、合并开关、状态分色进度条与目录设置弹窗 |
| [`src/ext/icons.tsx`](src/ext/icons.tsx)、[`src/ext/index.ts`](src/ext/index.ts) | 扩展图标（如双三角快进/快退）与统一导出入口 |
| [`src-tauri/src/ext_player.rs`](src-tauri/src/ext_player.rs)、[`src-tauri/capabilities/ext-player.json`](src-tauri/capabilities/ext-player.json) | 独立播放窗 Rust 生命周期：全 `async` 命令 + `WINDOW_OP_LOCK`、Windows `WM_SIZING` 锁比例缩放、横/竖/方屏尺寸与中心锚点持久化（`ext_player_state.json`）、原子 `SetWindowPos` 居中重排与多显示器工作区钳制、延迟异步销毁消除卡顿 |
| [`src-tauri/src/downloads/`](src-tauri/src/downloads/mod.rs) | 单队列下载调度（`mod.rs`）、安全网络/Range/CENC 流下载（`stream.rs`）、HLS 并发拉取与 AES-128 解密（`hls.rs`）、FFmpeg 检测与纯 Rust 无损合并回退（`merge.rs`） |

### 2.3 上游 11 处 `[fork-ext]` 最小接线点

全部由 [`scripts/check-fork-ext.mjs`](scripts/check-fork-ext.mjs) 自动校验，合并上游产生冲突时只需保留这些带 `[fork-ext]` 标记的接线片段：

1. [`src/main.tsx`](src/main.tsx)：识别 `__HG_EXT_PLAYER_WINDOW__` 挂载独立窗入口。
2. [`src/app/App.tsx`](src/app/App.tsx)：桌面壳挂载 `<DesktopExtHost />`。
3. [`src/app/shell/DesktopChrome.tsx`](src/app/shell/DesktopChrome.tsx)：侧栏挂入 `<DesktopDownloadRailItem />`。
4. [`src/features/playback/PlayerControls.tsx`](src/features/playback/PlayerControls.tsx)：暴露 `leftExtraControls`、`infoExtraControls`、`extraControls` 三个可选插槽。
5. [`src/features/feed/FeedItemChrome.tsx`](src/features/feed/FeedItemChrome.tsx)：右侧操作栏「点赞」上方挂载 `<DesktopSocialExtButtons />`。
6. [`src/features/feed/FeedPlayerShellChrome.tsx`](src/features/feed/FeedPlayerShellChrome.tsx)：调用 `useDesktopFeedExt`，渲染 `{desktopExtControls.stageOverlay}` 与三组控件插槽（**高频冲突点**，合入上游新按钮如季切换时务必双方并存）。
7. [`src/features/feed/Home.tsx`](src/features/feed/Home.tsx)：注册 `registerHomeFeedDeck`，向独立窗提供首页列表与续载回调。
8. [`src/features/playback/Player.tsx`](src/features/playback/Player.tsx)：帖子播放器挂入快退/快进与复制地址按钮，并标记 `.player-pip-btn`。
9. [`src-tauri/src/lib.rs`](src-tauri/src/lib.rs)：引入 `downloads` 与 `ext_player` 模块、初始化目录、注册 command 及退出清理。
10. [`src/shared/i18n/backendKeys.ts`](src/shared/i18n/backendKeys.ts)（及 `i18n/packs/*.json`）：登记后端与扩展语义键。
11. [`.github/workflows/release.yml`](.github/workflows/release.yml)：Windows 便携版命名为 `HGhubX-extensions.exe` / `HGhubX-extensions_${v}_x64_portable.zip`，支持 `tag=ext-v*` 单独发 Windows 扩展版 Release。

---

## 3. 本次对话实战经验与教训

以下条目均来自本轮 Windows 实机反馈、上游同步及无头 Chrome 排查，后续改动同类区域前必须对照检查。

### 3.1 Windows 独立播放窗：线程模型、销毁卡顿与横竖屏定位

1. **窗口命令必须 `async`，严禁在 WebView2 UI 线程阻塞建窗或重入查询**：
   - **坑**：同步 `#[tauri::command] pub fn` 在 Windows WebView2 `WebMessageReceived` 回调线程直接调 `WebviewWindowBuilder::build()` 会触发 `CreateCoreWebView2Controller` 重入死锁（黑窗 + 主窗卡死）；在 `on_window_event(Moved)` 内调 `is_minimized()`/`is_maximized()` 也会引发重入问题。
   - **规则**：所有建窗/缩放/聚焦/关窗 command 必须是 `pub async fn`，用 `WINDOW_OP_LOCK` 串行并把阻塞操作放进 `tokio::task::spawn_blocking`；短时运行时锁绝不跨越 `.await` 或窗口 API。
2. **归还主窗消除卡顿**：
   - **坑**：在 `focus_main` 同时同步 `win.destroy()` 会阻塞 WebView2/DWM，且前端重复触发 `seek` 导致明显卡顿。
   - **规则**：归还/关闭时立即停音并 `hide()` 切焦点，延迟 `150ms` 核验打开代次（`open_seq`）无新会话后再异步 `destroy()`；主窗恢复进度前检查 `mediaEl.seeking`，避免重入 seek。
3. **横竖屏切换必须以窗口中心为锚点并原子更新**：
   - **坑**：仅调用 `set_size` 会以左上角为基准拉伸，用户拖到屏幕右侧或底部后切方向会大幅跳位甚至飞出屏幕/任务栏；先 `set_position` 再 `set_size` 还会出现中间态闪烁和事件回写污染记忆坐标。
   - **规则**：持久化并追踪用户最近手动定位的物理中心锚点（`anchor_center` / `lastCenterX` / `lastCenterY`），在 `open_blocking`（含复用窗与重开）和 `resize_for_video_blocking` 中统一以中心重算坐标并严格钳制到当前显示器 `WorkArea`；Windows 侧经 `win.with_webview` 单次原子 `SetWindowPos` 同步位移与缩放，刷新 `380ms` 稳定保护窗防止程序化 resize 覆盖用户锚点。

### 3.2 跨窗音频、滚轮切集与主窗防偷播协同

1. **跨窗恢复音频顺序：先 `setVolume`，再 `setMuted`**：
   - **坑**：上游 `store.tsx` 的 `setVolume(v)` 会顺带执行 `muted = (v === 0)`。先写 `setMuted(true)` 再写 `setVolume(0.7)` 会把原本静音的状态反手取消静音。
   - **规则**：任何跨窗同步或归还恢复音频时，永远**先调用 `setVolume`，再调用 `setMuted`**。
2. **独立窗关闭「上下划切集」时的滚轮换剧 + 主窗硬锁静音**：
   - **坑**：关闭 `swipeEp` 后若直接拦截退出滚轮回调，独立窗无法滚轮换剧；同时跨窗触发 `setSwipeEp(false)` 或主窗滚动事件会让底层 `<video>` 偷播串音。
   - **规则**：
     - 独立窗必须完整接入首页 `feedVideoIds` 与后台翻页回调，复刻原版 `useFeedViewport.ts` `{ passive: false }` 滚轮引擎（开启切集切分集、关闭切集直接换剧，非全屏集边界自动跨剧，不要拿滚轮去调音量）；
     - 独立窗活跃期间，主窗底层 `<video>` 通过同步 `useLayoutEffect` 施加暂停+静音硬锁（监听并拦截 `play`/`playing`/`canplay`/`loadeddata`/`volumechange`），且首页占位卡片提升至 `z-index: 60` 拦截滚轮与点击。
3. **独立窗已开启时，主窗浏览点击其他视频应原地切播到独立窗**：
   - **坑**：若对主窗新推入栈的 `feed` 页无条件关闭独立窗，用户边看小窗边选下一部时会被强行拉回主窗。
   - **规则**：`DesktopExtHost` 在 `useLayoutEffect` 中无闪烁弹出新推入的 `feed` 视频页，保持用户留在原浏览页并通过 `hg:ext-player-load-video` 通知已打开的独立窗就地切播（同步更新归还来源页）；阅读图文帖子也不关闭独立窗。
4. **独立窗鼠标移出自动隐藏后必须能即时唤出**：
   - **坑**：在 `onMouseLeave` 直接调用 `useFsIdle` 的 `setIdle(true)` 会进入手动清屏锁，鼠标再移入移动时 `stageProps` 只调 `arm()` 不清 `idle`，导致控件永久消失。
   - **规则**：改用独立 `mouseLeft` 状态，在进入/移动/点击/按键时清零并调用 `wake()`，且不要把 `{...stageProps}` 展开在自定义指针回调前后导致互相覆盖。

### 3.3 控件布局、响应式缩放与透明音量条

1. **控件绝不允许换行，也绝不允许按钮变形或字号过小**：
   - **坑**：上游 `3.9.2` 给 `.desktop-control-row` 加上 `flex-wrap: wrap` 并新增带 `min-width: 4em` 的画面比例按钮后，主窗底部控件在普通宽度或打开 `372px` 右侧停靠栏时直接折成两行；独立窗若直接用全局缩放或无下限缩放会导致竖屏控件被裁切、圆形置顶/最小化/关闭按钮变椭圆、标题字体过小。
   - **规则**：
     - 主窗在 `src/ext/desktopExt.css` 对 `.win-root .desktop-controls` 启用 `container-type: inline-size`、对 `.desktop-control-row` 强制 `flex-wrap: nowrap`，并在 `@container` `860px` / `660px` / `520px` 分级收紧间距与次要按钮（同时覆盖窗口缩放和右侧选集/评论栏展开）；
     - 独立窗使用水平受限的有界缩放 `--ext-ui-scale`（`[0.78, 1.22]`）、最小内宽 `380px`、字号保底、圆形按钮锁定 `1:1`，底栏同样强制单行并在 `800px` / `620px` / `500px` 分级渐隐次要控件。
2. **音量条设计定型：双窗统一透明背景垂直浮层 + 零移位 + 不断链**：
   - **坑**：
     1. 上游行内水平展开 `74px` 音量条会在悬停时把整行控件向左推挤导致跳动或换行；
     2. 竖屏下静音按钮的 `data-tooltip` 会盖住上方音量条；
     3. 静音按钮与悬浮滑块之间有间隙时，鼠标刚往上移就触发 `mouseleave` 关闭；
     4. 给悬浮音量条加不透明深色胶囊/卡片底框会遮挡视频画面，与周边透明控件风格不符；
     5. 上游 `src/index.css` 的 `.win-root[data-portrait-dock="true"]` 与 `:focus-within` 选择器优先级很高，漏写覆盖会导致点击静音后滑块卡死展开或露出不透明底框。
   - **规则**（已由维护者看彩色底图实测确认，勿随意改回不透明底框）：
     - 主窗、主窗竖屏停靠态与独立窗统一使用静音按钮正上方垂直浮层：`background: transparent; border: 0; box-shadow: none; border-radius: 0;`；
     - 白色轨道（`#fff` + `rgba(255,255,255,0.32)`）与 `11px` 白色圆点滑块配合 `filter: drop-shadow(0 1px 4px rgba(0, 0, 0, 0.78))`，在亮色与暗色画面上均清晰可读且零遮挡；
     - `bottom: calc(100% + 14px)` 避开进度条；`::after` 提供 `22px` 透明悬停桥，配合双窗（`DesktopExtHost.tsx` 与 `ExtPlayerWindow.tsx`）`260ms` 移出缓冲与拖拽保活，同时屏蔽静音按钮 `data-tooltip` 并显式覆写 `:focus-within`。

### 3.4 提示通知、浅色主题与下载弹窗

1. **单槽通知与独立窗原版提示**：复制视频地址由 [`src/ext/videoUrl.ts`](src/ext/videoUrl.ts) 统一走 `ACTION_TOAST_SLOT`（独立窗传 `silent: true` 改走本窗 `<ToastHost>`），避免点击一次弹出两条通知，并确保独立窗切集/操作提示与原版一样清晰醒目。
2. **双主题变量约束**：扩展 CSS 严禁引用未定义的 `--ink`/`--s2`/`--edge` 变量（浅色模式下回退成白色字导致分集列表隐形），一律使用宿主既有的 `--p-*` / `--ios-edge` 与语义色工具类。

### 3.5 上游合并与无头 Chrome 截图实测踩坑

1. **同步上游时的必查清单**：
   - 合并 `origin/main` 后第一时间核查 `src/features/feed/FeedPlayerShellChrome.tsx`（合并冲突高频点）与 `src/index.css`（检查是否新增 `flex-wrap`、`.player-volume` 或高优先级选择器）；
   - 检查上游新增的播放器功能（如 `3.9.2` 的 `useVideoFit` 画面适应与分集标题、`3.9.3` 的同源季切换）是否需要同步接入 [`src/ext/ExtPlayerWindow.tsx`](src/ext/ExtPlayerWindow.tsx)。
2. **无头 Chrome 模拟 Tauri 环境的坑**：
   - Mock 主窗 IPC 时，首页数据接口是 `api_feed`（不是 `api_home`），且 `source_state` 中的激活源必须包含 `active: true`，否则首页停留在引导页；
   - 渲染彩色测试底图时，直接给 `<video>` 设置 `backgroundImage` + `backgroundSize: cover` + `backgroundRepeat: no-repeat` 并调用 `v.removeAttribute("poster")`（同时保留 `poster` 会和 `backgroundImage` 叠加产生双图接缝）；
   - 隐藏离线 Mock 触发的「视频暂时无法加载」提示框时，**切勿**用宽泛的 `el.closest(".pointer-events-auto")` 向上隐藏，否则可能误中整块播放器容器导致整屏黑掉；应按「包含 `重试` 按钮、尺寸 `< 460×320` 且内部不含 `<video>`」精确过滤。

---

## 4. 常用命令速查（Windows 分叉日常）

### 本地前置校验（提交前必跑，轻量且不涉及非 Windows 端）

```sh
node scripts/check-fork-ext.mjs
pnpm check:i18n
node scripts/check-size-budgets.mjs
node scripts/check-doc-links.mjs
node scripts/check-shell-purity.mjs
pnpm build
```

> 仅修改文档（如 `GEMINI.md`、`docs/**`）且不改代码与 `i18n/**` 时，只需运行 `node scripts/check-doc-links.mjs` 与 `node scripts/check-shell-purity.mjs`（CI 会按 `paths-ignore` 自动跳过）。

### 仅触发 Windows 端测试构建（须先获维护者确认）

```sh
gh workflow run release.yml --ref feat/desktop-fork-extensions -f platforms=windows -f quick=false -f tag=""
```

### 发布 Windows 扩展版 Release（仅维护者明确要求发版时执行）

```sh
gh workflow run release.yml --ref feat/desktop-fork-extensions -f platforms=windows -f quick=false -f tag="ext-vX.Y.Z"
```
