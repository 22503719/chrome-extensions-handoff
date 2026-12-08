# Web AI 交接文档（非本地环境通用版）

> **给接手 AI 的环境说明**：你当前运行在**网页版对话环境**，无法直接访问用户本地文件系统、终端或本地浏览器实例。本交接文档已将项目上下文、关键代码配置、审核原文、已完成修改与待办事项**自包含**整理如下；如需修改代码或查看截图，请按文末「需用户上传/提供的附件清单」向用户索取对应文件。

---

## 会话总览（当前并行两条任务线）

1. **任务线 A — Gather Chrome 扩展（Chrome Web Store 上架审核 `Yellow Argon` 整改）**：`0.1.27` 版本包体与标题/本地化问题已解决，目前仅卡在 CWS 后台**英文商品详情页（Store Listing）描述**含过多格式关键字导致被拒，需用户在已登录的 CWS 开发者后台更新描述并重新提交审核（或根据后续审核结果继续调整）。
2. **任务线 B — ClipForge 视频下载扩展（v1.0.384 测试与 Bug 修复）**：已完成全量页面/核心功能验证，并修复了 6 项主要 Bug（含 Facebook 滚动后横屏视频漏抓问题），已打出修复版压缩包；待办为等待用户实机复测 Facebook 滚动、补充需登录平台（抖音/TikTok/X/IG）单视频验证，以及可选修复后台 Service Worker 残留的小报错。

---

## 任务线 A：Gather Chrome 扩展 — Chrome Web Store 审核整改

### 1. 基本信息与当前状态
- **扩展名称（`extName`）**：`Gather — Save & Organize ChatGPT & Gemini Chats`
- **当前版本号**：`0.1.27`
- **CWS 应用 ID**：`ifenhaaplbanibijgjbmkaogoebmegpi`
- **CWS 开发者后台商品详情页直达链接**：
  `https://chrome.google.com/webstore/devconsole/24bda770-b6b2-405b-bb5c-ca951d065476/ifenhaaplbanibijgjbmkaogoebmegpi/edit/listing?hl=zh_CN`
- **当前状态**：`已拒绝`（违规日期：2026 年 12 月 2 日，版本 `0.1.27` 草稿）

### 2. 扩展包清单状态（`0.1.27` 已确认合规）
`manifest.json` 关键配置（MV3）：
- `manifest_version`: `3`
- `short_name`: `"Gather"`
- `default_locale`: `"en"`（已移除 `_locales/zh_CN/`）
- `minimum_chrome_version`: `"116"`
- `permissions`: `["storage", "unlimitedStorage", "sidePanel", "downloads"]`（已精简，无 `scripting` 权限）
- `host_permissions`: `["https://chatgpt.com/*", "https://gemini.google.com/*"]`
- `side_panel.default_path`: `"sidepanel.html"`
- `background.service_worker`: `"background.js"`
- `content_scripts`: 分别注入 `https://chatgpt.com/*` (`content-scripts/chatgpt.js`) 与 `https://gemini.google.com/*` (`content-scripts/gemini.js`)
- `commands`: `_execute_action` (`Alt+S`), `export-current` (`Alt+Shift+E`)

`_locales/en/messages.json` 摘要描述（`extDescription`，已消除关键字堆砌）：
> `Save, organize, search, and export your ChatGPT and Gemini conversations locally in your browser — 100% private and free.`

### 3. 最新被拒原因原文（核心阻塞点）
- **违规类型**：垃圾内容和商店中的排名（Spam and Placement in the Store）
- **违规参考 ID**：`Yellow Argon`
- **违规行为**：产品说明中有过多关键字
- **审核点名命中的英文文本**：
  `"Markdown (.md), Obsidian (with YAML frontmatter), Word (.doc), Long Image (2× PNG), PDF, TXT, HTML, and JSON"` / `"Markdown, Obsidian YAML, Word (.doc), Long Image (PNG), PDF, TXT, HTML, and JSON"`
- **排查结论**：标题与中文语言包问题已在 `0.1.27` 解决；此次被拒**仅因 CWS 开发者后台的英文 Store Listing 说明中仍保留了上述连续罗列文件格式/扩展名的语句**（压缩包本身无需重打，除非还发现其他后台多语言标签页也写了同类列表）。

### 4. 已准备好的无关键字堆砌英文说明（可直接替换）
以下文案已将导出格式列表改写为自然语义描述，移除所有连续列举的格式关键词：

```text
Gather automatically saves your ChatGPT and Google Gemini conversations locally in your browser, so your AI history stays searchable, organized, and readable even offline.

Key features:
• Automatic local library: Captures your conversations in the background with separate spaces for ChatGPT and Gemini.
• Folders, tags, and instant search: Group chats into custom folders, add tags, bookmark important replies, and find anything quickly with full-text search.
• Clean document reader: Read long conversations like an article with a built-in question outline, one-click code block copy, and offline access.
• Flexible export: Save individual chats or your entire library as clean documents, notes, images, or structured backups whenever you need them.
• Prompt library: Save reusable prompts and insert them directly into ChatGPT or Gemini by typing // in the composer.
• Sidebar sync & cleanup: Browse your ChatGPT and Gemini history from the side panel and archive or remove old conversations in batches.

Privacy first:
Gather runs 100% locally in your browser. There are no external servers, no analytics, and no tracking — your conversations never leave your device.
```

### 5. 任务线 A 的下一步
1. 确认用户是否已在 CWS 开发者后台完成以下检查与替换：
   - 进入上述 `edit/listing` 页面，切换查看所有已启用的语言标签页（尤其是 `English` 以及若存在的中文/其他语种），确认没有任何一段保留了 `Markdown (.md), Obsidian..., Word (.doc), ... JSON` 或类似的连续格式/关键词堆砌。
   - 替换英文说明为上方文案，保存草稿并重新提请审核（不涉及代码改动，无需重新上传 `0.1.27` zip）。
2. 如提交后再次收到新拒绝截图，请用户上传最新拒绝详情截图并由网页版 AI 逐条对照 `Yellow Argon` 或其他政策码进行文案合规改写。

---

## 任务线 B：ClipForge 扩展（`Video Downloader for m3u8 & HLS - ClipForge` v1.0.384）

### 1. 基本信息与当前状态
- **扩展版本**：`v1.0.384`（Manifest V3，含 Side Panel `content/sidebar.html`、Service Worker `service/main-v2.js`、页面注入嗅探脚本等）
- **当前状态**：已完成静态检查（36 个 JS 文件 `node --check` 零语法错误）、多平台功能/下载测试，并已修复以下 6 项问题后重打包为 `ClipForge-v1.0.384-fixed.zip`（约 3.08 MB）。

### 2. 已完成的修复与验证结论

| 模块/文件 | 发现的问题（Root Cause） | 已实施的修复方案 | 验证结果 |
|---|---|---|---|
| `manifest.json` | 存在不被识别的 MV3 顶层键 `openPanelOnActionClick` 和 `allowFileAccess` | 移除这两个非法顶层键 | 浏览器加载后 `manifestErrors: []` |
| `content/clipforge-v3-ui.js` (`L1839`) | 历史记录计数 `histN` 多写了 `&& mediaForName(d.name)`，与 `buildHistoryList` 条件不一致，导致有下载记录却显示 `0 items` | 移除 `&& mediaForName(d.name)`，统一为 `dls.filter((d) => d.state !== 'in_progress').length` | 回归测试显示 `1 item` 且列表正常渲染 1 行 |
| `content/clipforge-v3-ui.js` (`L2240`) | `totalBytesOf` 内的调试助手 `_dbg` 写成了 `return _dbg('r1', val, { expr: "val" });` 引发无限递归 | 改为 `return val;` | JS 语法校验通过 |
| `content/clipforge-v3-ui.js` (`L5693-5709`) | `_vidKey` 对不含 6 位以上数字 ID 的通用/HLS 页面返回空字符串 `''`，导致哈希退化为 `'site:<site>'`，跨页面“已保存（Saved）”状态互相污染 | 增加 FNV-1a URL 哈希兜底：`'u' + (h >>> 0).toString(36)` | W3Schools MP4 下载后同标签页跳转 `hlsjs.video-dev.org/demo/`，正确识别 5 档 HLS 且未误标 Saved |
| `injected/youtube.js` | `YOUTUBEJS` `ParserErrorHandler` 输出大量控制台警告 | 在 `function UD(t){yo=t}` 后追加 `UD(()=>{});` 静默告警，同时保留 JIT 回退逻辑 | YouTube 4K 复测解析出 36 个格式（`2160p..144p`）且无 YouTube 运行时警告 |
| `injected/facebook-api-index.js` + `content/clipforge-site-rules.js` + `injected/clipforge-site-rules.js` + `content/platforms/facebook.js` | Facebook 页面 Payload 常含多个 `dash_manifests`，原 `scanPagePayload` 匹配第一个 XML 后直接 `break` 且仅按 `location.href` 建键，导致滚动后横屏视频/后续视频漏抓；`needsActivePath` 漏了 `/` 与 `/share/[vr]`；`durTolSec` (`0.6s`) 过严；`titleFallback.whenRe` 未兼容 `(17) Facebook` 未读数前缀 | 1) 改用 `extractAndReportFromText` 提取全部 `dash_manifests` 与转义 MPD，按 `sourceHref + '#mpd:' + Math.round((parsed.dur \|\| 0) * 10) + ':' + firstUrl` 独立建键；<br>2) 增加 `browser_native_hd_url` / `playable_url_quality_hd` / `browser_native_sd_url` / `playable_url` 渐进式 MP4 兜底与 `scanInlineScripts()` + `durSig` 校验；<br>3) `needsActivePath` 放宽为 `/(reel\|watch\|videos?\|share/[vr])\|^/?$/`；<br>4) `durTolSec` 从 `0.6` 放宽到 `1.5`；<br>5) `titleFallback.whenRe` 更新为 `^(?:\(\d+\)\s*)?Facebook$` | 实机验证 Facebook 横屏 Reel `2132682507338396` 抓出 7 档 MP4（`1440p..360p`），同标签切换 `1118612580526447` 抓出 `1280p/960p`，0 报错 |

### 3. 测试覆盖情况汇总
- **已验证通过**：
  - 6 个内置页面全渲染通过（`sidebar.html`、`popup.html`、`clipforge-settings.html`、`clipforge-membership.html`、`desktop-setup.html`、`worker-host.html`），无破图、无页面报错；设置项持久化、规则刷新、会员安装检查均正常。
  - 真实 MP4 下载（`w3schools.com/html/html5_video.asp` 的 `mov_bbb.mp4`，`0.56 MB` 保存成功，免费额度 `6 -> 5`）。
  - 已通过的平台：YouTube（36 档）、Bilibili（`480p/360p`）、`hlsjs.video-dev.org/demo/`（5 档 HLS）、Reddit `r/Unexpected`（2 个 MP4）、Vimeo `player.vimeo.com/video/1084537`（3 个 MP4）、Twitch 首页播放器（5 档）、已登录状态的 Facebook Watch/Reel（含横屏）。
- **尚未完整验证 / 仅测到登录墙或信息流提示的平台**：
  - 抖音（`douyin.com/jingxuan`）、TikTok（`tiktok.com/explore`）、X（`x.com/NASA/media` 重定向登录）、Instagram（`instagram.com/reels/`）——此前在未登录状态下仅测到正常的 feed/login 提示，**未完成登录后的单视频嗅探与下载实测**。
- **已知残留问题（待确认是否需要继续修）**：
  1. **Facebook 信息流实时滚动体验**：虽然已针对横屏与多 MPD 做了修复且独立 Reel URL 测试通过，但尚未收到用户在实际刷 Facebook Home/Feed（`facebook.com/`）持续滚轮加载新横屏视频时的最新反馈。若仍漏抓，下一步需重点排查 `injected/facebook-api-index.js` 第 300 行之后的底部 Hook / GraphQL 滚动响应拦截（`fetch`/`XHR`）与 `service/main-v2.js` 的 `onMessage` 汇总逻辑。
  2. **Service Worker 轻微报错**：测试过程中后台出现过 `"Unchecked runtime.lastError: The message port closed before a response was received."`（通常是 `ping` 或即发即弃型 `chrome.runtime.sendMessage` 未调用 `sendResponse` 或接收端提前关闭端口所致）。

---

## 需用户按需提供给网页版 AI 的附件清单

由于网页版 AI 看不到本地磁盘，如果要在网页版继续推进以下任意分支，请用户直接上传对应文件或截图：

1. **若继续处理 Gather 商店审核（任务线 A）**：
   - 上传 Chrome Web Store 开发者后台「商品详情（Listing）」各语言页当前填好的描述截图/文本，或新提交后的审核结果截图。
2. **若继续排查 ClipForge 代码或 Facebook 滚动问题（任务线 B）**：
   - 上传 `injected/facebook-api-index.js`（尤其是 300 行之后的 GraphQL/fetch 拦截部分）和 `service/main-v2.js`（如排查 `message port closed` 或消息汇总），或直接上传最新的 `ClipForge-v1.0.384-fixed.zip` 解压后的相关源文件。
   - 若实测抖音 / TikTok / X / Instagram 或 Facebook 滚动仍有问题，附上当时浏览器侧边栏截图 + DevTools Console/Network 报错信息。
