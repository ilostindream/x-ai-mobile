# X助手 · 手机 AI 评论

独立 MV3 浏览器扩展，面向安卓手机浏览器上的 X（Twitter）网页版：在回复框旁生成中文评论草稿，支持自建代理、推文图片/视频下载与推文翻译。

当前版本：**v1.2.2**（`manifest.json`）

> 本仓库由桌面扩展 `X-Helper` 的 `mobile-ai/` 目录拆出，保留了原仓库中该目录的 12 个提交历史。桌面扩展仓库：<https://github.com/ilostindream/X-Helper>

## 功能

- 回复推文时点右下角 AI 悬浮球，按 8 种风格生成中文评论草稿；草稿可编辑、复制、自动填入回复框（优先走编辑器原生粘贴通道，失败才分级降级）。
- 可指定自建 OpenAI 兼容代理（Cloudflare Worker 示例见 `proxy/worker.js`），真 API Key 只放服务端 Secrets，手机端只存代理令牌；配置、草稿、历史均留在本机。
- 推文翻译与「中译英」：与桌面版同口径，缓存命中前校验原文，避免内容改动后仍显示旧译文。
- 推文图片/视频下载：GIF 直下；X 视频是 HLS 流，会筛掉 fMP4 假切片并做体积校验，失败时退回复制流地址。

## 目录

- `manifest.json` — MV3 配置
- `src/` — 内容脚本、后台、注入桥、样式与翻译引擎
- `proxy/worker.js` — 自建 Cloudflare Worker 代理示例
- `probe/` — 注入环境自检扩展
- `tests/` — 零依赖 Node 回归与运行时冒烟测试
- `STORE.md` — Edge / Chrome 商店上架文案与步骤

## 安装与测试

本地加载：把 `src/`、`icons/`、`proxy/`、`manifest.json` 按根目录结构打包为 zip（商店版 manifest 在根目录），在手机浏览器的扩展页加载。详细上架材料见 `STORE.md`。

回归测试：

```bash
node tests/test_mobile_ai.js
node tests/smoke_runtime.js
```

## 隐私与限制

- 不读取 X Cookie；AI 请求只发往用户自填的服务商或自建代理。媒体下载走 X CDN。
- 真 Key 不落手机；`proxy/worker.js` 中的 `UPSTREAM_KEY` / `PROXY_TOKEN` 需用户自己配置，仓库内没有硬编码密钥。
- **真机验证基线是 v1.0.2**；v1.1.0–v1.2.2 为后续迭代，尚未在真机逐一复验，遇到问题请按版本反馈。

## 许可

原创作者 @lostindream。仅供个人学习与自用，禁止未经授权的商业用途、二次打包分发或去除版权声明。
