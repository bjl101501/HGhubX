# HGhubX TV tv-v3.9.1

本次更新面向 Android TV 独立版，支持列表与搜索混排图文帖子卡片的可播性识别，并同步原生纯图文源包校验与跨源搜索支持（标准版同步发布 `v3.9.1`）。

## 新增与优化
1. **列表与搜索混排帖子卡片支持（#723）**：TV 首页、浏览页、本地目录索引与跨源搜索均保留 `VideoCard.kind: "post"`，在首页与浏览混排列表自动校验帖子内嵌视频可播性，并以独立去重键兼容旧版目录检查点。
2. **原生纯图文源支持与跨源搜索适配（#723）**：同步放宽纯图文源包校验，跨源搜索针对纯图文源自动按 `kind: "post"` 查询。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.9.1_arm64.apk`、`HGhubX-TV_3.9.1_arm.apk`、`HGhubX-TV_3.9.1_x86_64.apk`（`com.hghubx.tv`，`versionCode=3009001`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.9.0` 及更早版本直接覆盖升级，保留已导入视频源、站点 Cookie、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos。

## 验证
- 主干最新代码（PR #723）已通过[TV CI #50796618087](https://github.com/zxsos/HGhubX/actions/runs/50796618087)与[标准版 CI #50796617917](https://github.com/zxsos/HGhubX/actions/runs/50796617917)。
- 发布前已完成本地版本字段同步、i18n、文档链接、壳净度、体积预算与 Apple 工作流核验；三 ABI TV 正式安装包由 `tv-v3.9.1` TV Release workflow 构建签名发布。
