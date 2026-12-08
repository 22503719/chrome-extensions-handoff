# 项目交接说明（网页版 AI 直读版）

> **给接手 AI 的话**：这是发给**网页版 AI**的交接文档（网页版看不到用户电脑上的本地文件，本仓库就是完整资料库）。所有背景、改过什么、卡在哪里、下一步做什么都在下面，用大白话写清了，直接往下看就行。

---

## 一句话看懂现状

这个仓库里有两个 Chrome 浏览器扩展项目：

| 项目 | 仓库目录 | 一句话进度 | 当前还要做什么 |
|---|---|---|---|
| **1. Gather**（AI 聊天记录保存扩展） | `gather/` | 代码和包体（`0.1.27`）都已过关 | 在 Chrome 商店后台**改一下英文简介文案**，重新提交审核 |
| **2. ClipForge**（网页视频下载扩展） | `clipforge/` | 主要 Bug（含 Facebook 横屏漏抓）**已修完** | 等用户刷 Facebook 实测滚动效果 + 补测几个需登录的视频网站 |

---

## 项目 1：Gather（保存 ChatGPT / Gemini 对话）

### 1. 现在发生了什么？
- 扩展名称：`Gather — Save & Organize ChatGPT & Gemini Chats`
- 当前版本：`0.1.27`（CWS ID：`ifenhaaplbanibijgjbmkaogoebmegpi`）
- 之前被 Chrome 商店退回的原因有好几项，**现在包体、名称、权限、中文语言包的问题都修完了**。
- 唯独剩下**最后 1 个问题（参考码：`Yellow Argon`）**：Chrome 商店后台的**英文商品简介**里有一句连续堆砌格式名的话，被判定为“堆砌关键字”：
  > `"Markdown (.md), Obsidian (with YAML frontmatter), Word (.doc), Long Image (2× PNG), PDF, TXT, HTML, and JSON"`

### 2. 下一步怎么解决？（不用改代码、不用重传压缩包）
1. 请用户在浏览器打开商店后台的商品详情页：
   `https://chrome.google.com/webstore/devconsole/24bda770-b6b2-405b-bb5c-ca951d065476/ifenhaaplbanibijgjbmkaogoebmegpi/edit/listing?hl=zh_CN`
2. 检查所有语言标签页（重点是英文），把里面“连续列举文件格式名称”的那段话删掉，换成下面这段**已经改好的安全文案**：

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

3. 保存草稿并重新提交审核。如果后续又被退回，让用户把新的审核拒信截图发给你，再按新提示继续改文案。

---

## 项目 2：ClipForge（m3u8 / HLS / MP4 视频下载器）

### 1. 已经修好了哪些问题？（无需重复排查）
当前 `clipforge/` 目录里是 **v1.0.384 的已修复版本**，之前测出并修掉的 6 个 Bug 如下：

1. **配置报错已修**（`manifest.json`）：去掉了两个不合规的顶层配置项（`openPanelOnActionClick`、`allowFileAccess`），加载时零报错。
2. **下载历史数量显示 `0 items` 已修**（`content/clipforge-v3-ui.js`）：统一了计数条件和列表过滤条件，显示数量准确。
3. **调试函数死循环已修**（`content/clipforge-v3-ui.js`）：修复了 `totalBytesOf` 里 `_dbg` 自己调自己的死循环。
4. **不同网页之间“已保存”状态串号已修**（`content/clipforge-v3-ui.js`）：给没有独立 ID 的普通视频页补了网址哈希兜底，不再误把别的网页当成已下载。
5. **YouTube 刷屏警告已修**（`injected/youtube.js`）：静默了 `YOUTUBEJS` 的冗余告警日志，实测可正常抓出 36 个画质选项（`2160p..144p`）。
6. **Facebook 滚动后横屏视频抓不到已修**（`injected/facebook-api-index.js`、`content/clipforge-site-rules.js`、`injected/clipforge-site-rules.js`、`content/platforms/facebook.js`）：
   - 原来读到第一个视频信息就直接跳出，现在改成**提取页面里的全部视频清单**，并用“链接 + 时长 + 视频地址”分开编号，不再互相覆盖；
   - 补了常见 MP4 备选字段和内联脚本扫描；
   - 放宽了 Facebook 首页/分享链接识别范围、时长容差（`0.6s -> 1.5s`）以及标题兼容（如 `(17) Facebook`）。
   - 已实测横屏 Reel 能正常抓出 7 档画质（`1440p..360p`）。

### 2. 测试进展怎么样？
- **已验证通过**：扩展内置 6 个页面、设置保存、常规 MP4 下载、YouTube、B站、HLS 测试流、Reddit、Vimeo、Twitch、已登录状态下的 Facebook 单个视频/Reel。
- **只测到登录墙、还没用登录账号细测的**：抖音、TikTok、X（Twitter）、Instagram。

### 3. 接下来还差什么？
1. **确认 Facebook 首页一直往下滑时好不好用**：如果用户刷新页面、在 Facebook 首页持续滚动后，横屏视频**还是偶发漏抓**，请重点排查：
   - `clipforge/injected/facebook-api-index.js`（第 300 行之后的滚动请求 / GraphQL 拦截逻辑）
   - `clipforge/service/main-v2.js`（后台汇总和分发逻辑）
2. **可选小修**：后台偶尔会有 1 条小报错 `Unchecked runtime.lastError: The message port closed before a response was received.`（通信端口提前关闭导致，不影响主要下载，用户要求时再处理即可）。
3. **补测登录平台**：如果用户需要验证抖音、TikTok、X、Instagram 的实际下载效果，指导用户在浏览器登录对应账号后再点开单个视频测即可。

---

## 仓库目录速查

- `README.md` / `docs/HANDOFF_WEB.md`：本说明文档
- `clipforge/`：ClipForge v1.0.384 修复后完整源码
- `gather/`：Gather v0.1.27 完整源码
