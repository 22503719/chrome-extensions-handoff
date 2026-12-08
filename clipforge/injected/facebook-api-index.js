/* ============================================================================
   [ClipForge] Facebook 多档直链 + caption 标题提取（ISOLATED content script，document_start）
   ── 为什么需要这个文件（2026-10-10 实测，用户报「FB 标题错 + 滚动抓不到新视频」）──
     · 站点规则 facebook(inline-dash) 只扫**内联 <script> 且取第一份** MPD：
       Reels 是 SPA，滚动换 reel 后内联 payload 不更新（实测4次滚动指纹完全不变）→
       永远是第一个视频的档位；title 源 document.title 恒为 "(1) Facebook"；
     · 上游 injected/facebook.js 能按当前 URL 重取载荷（滚动后时长全对），但它的
       playlist 条目**没有 URL 字段**（mpd-parser 描述符 + master_url 为 data: MPD），
       面板 usable() 判空壳丢弃 → 行从不显示；title 也是 none。
   ── 本文件的路线（实证吸收两条 + 竞品对照，见 docs-competitor-platforms.md）──
     · 档位：与头部竞品 **VDH**（FB= DASH 清单 + mpd-parser → on_media）和上游同构 ——
       按当前 location.href **重新 fetch 页面载荷**（上游 Wh 路线，SPA 滚动后必新），
       正则抠 dash_manifests / 转义 manifest 串 → DOMParser 解析 →
       每档带 **BaseURL 完整 mp4 直链**（可下载）+ 分辨率/码率；
     · 标题：竞品 VDH 用探针读 DOM/meta（reels 的 og:* 实测为空）→ 这里用
       video.closest('[role="article"]').innerText 清洗（唯一实测非空标题源）；
     · 竞品 Video Downloader Web 走 fb_dtsg + video_data_async 接口（更重，需 webRequest
       抓 token），暂不引入；若 DOM 标题未来失效可转该路线。
     · .mpd fetch/XHR 钩子保留兜底（部分页面形态会直接拉清单）。
   ── 上报 ──
     on_media 协议（serde 包装与 injected/clipforge-generic-hls.js 同构），channel 1；
     type=http_playlist（直链，见 report() 内注释）。
   ── 注入方式 ──
     manifest：world=ISOLATED（必须——ISOLATED 才有 chrome.runtime.sendMessage，
     MAIN world 报文会静默失败，实测教训见文件尾注），run_at=document_start，
     matches facebook.com/fb.watch。
   ========================================================================== */
(() => {
  'use strict';
  if (window.__cfFbMpdInstalled) return;
  window.__cfFbMpdInstalled = true;
  window.__cfFbMpdN = 0;                       // 已上报条数（诊断钩子）

  const CHANNEL = 1;

  function hashOf(str) {
    let i = 0, m = 0;
    for (let k = 0, h; k < str.length; k++) {
      h = str.charCodeAt(k);
      i = Math.imul(i ^ h, 2654435761);
      m = Math.imul(m ^ h, 1597334677);
    }
    i = Math.imul(i ^ (i >>> 16), 2246822507);
    m = Math.imul(m ^ (m >>> 13), 3266489909);
    return 4294967296 * (2097151 & m) + (i >>> 0);
  }

  const seen = new Set();                      // 已处理的 URL（每个 reel 只报一次）

  /* ★ 页面载荷路线（2026-10-10 实测补入 —— .mpd fetch 钩子在顶层零触发）：
     Reels 的 MPD 不走顶层 window.fetch（性能里也看不到），但**按当前 URL 重新
     fetch 页面载荷**总能拿到该 reel 的 dash_manifests —— 上游 injected/facebook.js
     就是这条实证路线（Wh()：fetch(当前URL, Accept:text/html) → 正则抠 dash_manifests
     → mpd-parser），实测5次滚动5条全中、时长全对。
     我们与上游的差别：自己用 DOMParser 解析 → 产出**带 BaseURL 直链的多档**（可下载）
     + **caption 标题**（上游 playlist 无 URL 字段 → 面板判空壳丢弃、title 故意为 none）。
     SPA 换 reel → location.href 变 → 重新取（inline <script> 是旧的，实测指纹不变）。 */
  const reportedSig = new Set();
  function extractAndReportFromText(text, sourceHref) {
    if (!text) return 0;
    let count = 0;
    const xmlList = [];
    const seenXml = new Set();
    const pushXml = (x) => {
      if (typeof x !== 'string' || x.indexOf('<MPD') < 0) return;
      const sig = x.length + ':' + x.slice(0, 120) + ':' + x.slice(-80);
      if (seenXml.has(sig)) return;
      seenXml.add(sig);
      xmlList.push(x);
    };
    for (const m of text.matchAll(/"dash_manifests":(\[.*?\])/g)) {
      try {
        const arr = JSON.parse(m[1]);
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item && typeof item.manifest_xml === 'string') pushXml(item.manifest_xml);
          }
        }
      } catch (e) {}
    }
    for (const m of text.matchAll(/"(?:video_dash_manifest|dash_manifest_xml_string)":\s*"((?:\\.|[^"\\])*)"/g)) {
      try {
        const s = JSON.parse('"' + m[1] + '"');
        pushXml(s);
      } catch (e) {}
    }
    const titleNow = grabTitle();
    for (let idx = 0; idx < xmlList.length; idx++) {
      const parsed = parseMpd(xmlList[idx]);
      if (!parsed || !parsed.tiers.length) continue;
      const firstUrl = String((parsed.tiers[0] && parsed.tiers[0].url) || '').split('?')[0].slice(-48);
      const uniqueKey = sourceHref + '#mpd:' + Math.round((parsed.dur || 0) * 10) + ':' + firstUrl;
      if (reportedSig.has(uniqueKey)) { count++; continue; }
      reportedSig.add(uniqueKey);
      report(uniqueKey, parsed.dur, parsed.tiers, titleNow);
      count++;
    }
    // Progressive MP4 fallback for landscape/standard posts without DASH XML
    if (count === 0) {
      const tiers = [];
      const seenU = new Set();
      const addProg = (re, label, h) => {
        for (const m of text.matchAll(re)) {
          try {
            const u = JSON.parse('"' + m[1] + '"');
            if (/^https?:/i.test(u) && !seenU.has(u)) {
              seenU.add(u);
              tiers.push({ url: u, bw: 0, w: 0, h, label, bytes: 0, audio: '' });
              break;
            }
          } catch (e) {}
        }
      };
      addProg(/"(?:browser_native_hd_url|playable_url_quality_hd)":\s*"((?:\\.|[^"\\])*)"/g, '720p', 720);
      addProg(/"(?:browser_native_sd_url|playable_url)":\s*"((?:\\.|[^"\\])*)"/g, '360p', 360);
      if (tiers.length) {
        const vEl = [...document.querySelectorAll('video')].find((x) => !x.paused && x.duration > 0) || document.querySelector('video');
        const dur = (vEl && isFinite(vEl.duration) && vEl.duration > 0) ? Number(vEl.duration) : 0;
        const uniqueKey = sourceHref + '#prog:' + tiers[0].url.split('?')[0].slice(-48);
        if (!reportedSig.has(uniqueKey)) {
          reportedSig.add(uniqueKey);
          report(uniqueKey, dur, tiers, titleNow);
        }
        count++;
      }
    }
    return count;
  }

  let lastPayloadUrl = '';
  let lastDurSig = '';
  function scanInlineScripts() {
    try {
      const href = location.href;
      const scripts = document.querySelectorAll('script');
      let total = 0;
      for (const sc of scripts) {
        const t = sc.textContent;
        if (!t || (t.indexOf('dash_manifests') < 0 && t.indexOf('video_dash_manifest') < 0 && t.indexOf('browser_native_hd_url') < 0)) continue;
        total += extractAndReportFromText(t, href);
      }
      return total;
    } catch (e) { return 0; }
  }

  async function scanPagePayload() {
    try {
      const href = location.href;
      if (!href) return;
      const vNow = [...document.querySelectorAll('video')].find((x) => !x.paused && x.currentTime > 0);
      const durSig = vNow ? `${href}|${Math.round((Number(vNow.duration) || 0) * 2)}` : href;
      if (href === lastPayloadUrl && durSig === lastDurSig) return;
      lastDurSig = durSig;
      if (href !== lastPayloadUrl) {
        const res = await fetch(href, { credentials: 'same-origin', headers: { Accept: 'text/html' } });
        if (res && res.ok) {
          const html = await res.text();
          const n = extractAndReportFromText(html, href);
          if (n > 0) {
            lastPayloadUrl = href;
            seen.add(href);
            return;
          }
        }
      }
      // Fallback: scan live inline scripts (handles feed/watch scroll where URL stays same)
      scanInlineScripts();
    } catch (e) { /* 单轮失败不致命 */ }
  }
  scanPagePayload();
  setInterval(scanPagePayload, 1500);
  /* ★ FAST_URL_TRIGGER（2026-10-10 实测：滚动后面板旧行要停留 ~2-4s）：
     Reels 换条 = history.pushState 改 URL（ISOLATED 世界包不到页面的 history 调用，
     实测 window.history 是独立包装），只能轮询比对；250ms 一次，URL 一变立刻重取载荷，
     把新 reel 的入库延迟从「1.5~3s 间隔 + fetch」压到「一次 fetch」。
     原来那条 1.5s 间隔保留做兜底：fetch 失败时 lastPayloadUrl 不记账，下轮自动重试。 */
  let _lastHref = location.href;
  setInterval(() => {
    try {
      if (location.href !== _lastHref) { _lastHref = location.href; scanPagePayload(); }
    } catch (e) {}
  }, 250);

  /* ---- 标题（竞品 VDH 同思路：探针读 DOM；meta og:* 在 reels 实测为空）----
     ★ FB_META_NOISE（2026-10-10 实测容器原文，用户清单第 2 条「标题」）：
       容器文本里混着 FB 自己的元信息 —— 实测形如
         "樂冠廷 阿樂YGT · 在凱達格蘭大道 · 推荐帖子 · 9小时前9小时 · 台灣 · 台北市 · caption"
         "精緻生活小可爱 · 推荐帖子 · 6天前6天 · 分享对象： 公开#精致 #家"
       （「9小时前9小时」是可见时间与 aria 文本粘连）→ 这些都不是 caption：
         · **整段就是元信息**（推荐帖子 / 分享对象：xxx / 已赞助）→ 丢弃整段；
         · **段内混排**（时间戳、分享对象）→ 就地删除，保留同段 caption。 */
  const META_ONLY = /^(推荐帖子|推薦帖子|已赞助|已贊助|Sponsored|约|大約|分享|分享了帖子\d*|分享对象[：:].*|分享對象[：:].*)$/;
  const stripMeta = (s) => String(s)
    .replace(/\d+\s*(分钟|小時|小时|天|周|週|个月|個月|年)前(\s*\d+\s*(分钟|小時|小时|天|周|週|个月|個月|年))?/g, ' ')
    /* 「分享了帖子640718」= FB 分享帖的元信息（实测 "Vivi's Life Journey · 约 · 分享了帖子640718"） */
    .replace(/分享了帖子\d*/g, ' ')
    .replace(/分享对象[：:]\s*(公开|公開|朋友|所有人|只限我)/g, ' ')
    .replace(/分享對象[：:]\s*(公開|朋友|所有人|只限我)/g, ' ')
    .replace(/\s+/g, ' ').trim();
  /* ★ 清洗口径实测（probe-fb-title-raw.mjs 原文）：
       容器 [div[class].parentElement].innerText =
         "Amparo Mamparo Amparo Mamparo · 原声 江西上饶望仙谷，夜景才叫一个壮观美丽… 展开"
       · 「关注」「隐藏翻译」是 UI 噪声，剥词；
       · 作者名在**同一段里连排两次**（不是 "A · 关注 A"）→ 相邻段去重抓不到：
         整段就是一个重复短语时折叠成一份（`^(.{2,60}?)\s+\1$`，只对第 0 段做）；
         **不要用 `\b`** —— 对缅甸文/泰文等非 ASCII 字母不成立，实测漏折叠；
       · 「原声 #fyp…」同段混排：只能**剥掉"原声"词头**、不能整段丢（否则误杀 caption）；
       · 「展开 / See more」是按钮，去掉。
       单测：测试台 test-fb-title-clean.mjs（同一批样例同时校验**两个世界的两份同口径实现**）。 */
  /* 标题清洗（纯文本口径）：容器 innerText → 面板/入库标题。
     抽成独立函数 + 暴露 `window.__cfFbCleanTitle`，是为了让测试台直接调**产品真实实现**
     （测试脚本里留副本会随产品漂移 → 假绿；本项目已因此返工过）。 */
  function cleanTitleTextLocal(raw) {
    const s0 = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s0) return '';
    const cleanSeg = (s, isFirst) => {
      let t = String(s)
        .replace(/^关注\s*/, '').replace(/^已关注\s*/, '')
        .replace(/^原声\s*/, '');
      if (isFirst) t = t.replace(/^(.{2,60}?)\s+\1$/, '$1');
      return stripMeta(t
        .replace(/\s*(展开|收起|查看更多|See more|See less)\s*$/i, '')
        .replace(/隐藏(翻译|字幕)/g, '')
        .replace(/\d{1,2}:\d{2}(\s*\/\s*\d{1,2}:\d{2})?/g, ' '));
    };
    const segs = s0.split('·').map((s) => s.trim()).filter(Boolean)
      .map((s, i) => cleanSeg(s, i === 0))
      .filter((s) => s && s !== '关注' && s !== '原声' && !META_ONLY.test(s));
    const out = [];
    for (const s of segs) if (!out.length || out[out.length - 1] !== s) out.push(s);
    return out.join(' · ').slice(0, 120);
  }
  /* ★ 清洗口径改读**规则数据**（2026-10-11，用户要求）：
     配置来自 CF_RULES.titleCleanFor(location.href)（= 规则 JSON 的 params.titleClean，可远程下发），
     执行器是 CF_RULES.__titleClean。规则就绪前/拿不到时退回上面的本地实现（cleanTitleTextLocal）。
     两个入口都暴露：
       · window.__cfFbCleanTitle   —— 产品真实入口（优先数据）
       · window.__cfFbCleanTitleJS —— 本地 JS 实现（供 test-fb-title-clean 做"数据 ≡ 原 JS"对照） */
  let _tcCfg = null;
  const _resolveTitleClean = async () => {
    if (_tcCfg) return;
    try {
      for (let i = 0; i < 20; i++) {
        const R = globalThis.CF_RULES;
        if (R && typeof R.titleCleanFor === 'function') {
          const cfg = await R.titleCleanFor(location.href);
          if (cfg) {
            _tcCfg = cfg;
            try { window.__cfFbTitleCleanSrc = 'data'; } catch (e) {}
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      try { window.__cfFbTitleCleanSrc = 'local'; } catch (e) {}
    } catch (e) { try { window.__cfFbTitleCleanSrc = 'local'; } catch (e2) {} }
  };
  try {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _resolveTitleClean, { once: true });
    else _resolveTitleClean();
    setTimeout(_resolveTitleClean, 1500);
  } catch (e) {}

  function cleanTitleText(raw) {
    try {
      const R = globalThis.CF_RULES;
      if (_tcCfg && R && typeof R.__titleClean === 'function') return R.__titleClean(raw, _tcCfg);
    } catch (e) {}
    return cleanTitleTextLocal(raw);
  }
  window.__cfFbCleanTitle = cleanTitleText;         /* 产品入口（优先数据） */
  window.__cfFbCleanTitleJS = cleanTitleTextLocal;  /* 本地 JS 实现（等价性对照） */

  function grabTitle() {
    try {
      const vids = [...document.querySelectorAll('video')];
      const v = vids.find((x) => !x.paused && x.currentTime > 0) || vids[0];
      const box = v && (v.closest('[role="article"]') || v.closest('div[class]')?.parentElement);
      if (!box) return '';
      return cleanTitleText(box.innerText);
    } catch (e) { return ''; }
  }

  /* ---- MPD 解析（与规则 inline-dash __extractInlineDash 同口径） ---- */
  function parseMpd(xml) {
    let doc;
    try { doc = new DOMParser().parseFromString(xml, 'text/xml'); } catch (e) { return null; }
    if (!doc || doc.getElementsByTagName('parsererror').length) return null;
    const durTxt = (doc.documentElement && doc.documentElement.getAttribute('mediaPresentationDuration')) || '';
    const dm = /PT(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?/.exec(durTxt);
    const dur = dm ? (+(dm[1] || 0)) * 3600 + (+(dm[2] || 0)) * 60 + (+(dm[3] || 0)) : 0;
    const vids = [], auds = [];
    for (const as of doc.getElementsByTagName('AdaptationSet')) {
      const ct = String(as.getAttribute('contentType') || '').toLowerCase();
      for (const rep of as.getElementsByTagName('Representation')) {
        const bu = rep.getElementsByTagName('BaseURL')[0];
        const url = bu ? String(bu.textContent || '').trim() : '';
        if (!/^https?:/i.test(url)) continue;
        /* ★ AS_ATTR_FALLBACK（DASH 规范允许这些属性写在**父 AdaptationSet** 上）：
           实测有 reel 的 Representation 不带 width/height/FBQualityLabel → 取不到分辨率
           → 面板档位标签只能退化成码率词（甚至被误判成音轨）。先读 Representation，
           再回退父 AdaptationSet。 */
        const attrOf = (n) => rep.getAttribute(n) || as.getAttribute(n) || '';
        const mime = String(attrOf('mimeType') || '');
        const bw = Number(rep.getAttribute('bandwidth')) || Number(as.getAttribute('bandwidth')) || 0;
        const w = Number(attrOf('width')) || 0;
        const h = Number(attrOf('height')) || 0;
        const ql = String(attrOf('FBQualityLabel') || '');
        const isAudio = ct === 'audio' || /^audio\//i.test(mime);
        const isVideo = ct === 'video' || /^video\//i.test(mime);
        if (isAudio) auds.push({ url, bw });
        else if (isVideo) vids.push({ url, bw, w, h, ql });
      }
    }
    if (!vids.length && !auds.length) return null;
    auds.sort((a, b) => b.bw - a.bw);
    const bestAudio = auds[0] ? auds[0].url : '';
    vids.sort((a, b) => (b.h - a.h) || (b.bw - a.bw));
    const seenLabel = new Set(), tiers = [];
    for (const v of vids) {
      const label = (v.ql && /\d/.test(v.ql)) ? v.ql : (v.h ? v.h + 'p' : (v.bw ? Math.round(v.bw / 1000) + 'k' : 'Original'));
      const key = label + '|' + v.url.split('?')[0].slice(-40);
      if (seenLabel.has(key)) continue;
      seenLabel.add(key);
      /* ★ AUDIO_ONLY_FIX（2026-10-10 实测，用户清单第 3 条「分辨率是否有」）：
         原来这里写 `audio: bestAudio || v.url` —— 该 reel 的 MPD **没有 audio
         AdaptationSet** 时，音轨退化成 video URL，面板（clipforge-v3-ui.js:258）判据
         `video === audio → audioOnly=true` → 档位标签被 qualityLabel 渲染成
         "Audio 2017k"，**分辨率整列消失**（实测 verify-fb-full B 段）。
         无独立音轨的正确语义 = 空串（该 mp4 自带音轨，单源下载即可）。 */
      tiers.push({ url: v.url, bw: v.bw, w: v.w, h: v.h, label, bytes: (v.bw && dur) ? Math.round((v.bw / 8) * dur) : 0, audio: bestAudio });
    }
    return { dur, tiers };
  }
  /* MPD_PARSE_HOOK：把**产品真实实现**暴露给测试台（test-fb-mpd-parse.mjs 用
     chrome.scripting.executeScript world:ISOLATED 直接调它跑样例 MPD）。
     为什么不留一份"同口径副本"在测试脚本里：副本会随产品漂移，
     而这条解析链正是「分辨率整列消失」类 bug 的出事点（副本单测会假绿）。 */
  window.__cfFbMpdParse = parseMpd;

  /* ---- 上报 ----
     ★ 入库必须给**纯 JS 对象**（serdeMedia 在 saveState 时统一包装）——2026-10-10 实测教训：
       此前照抄 generic-hls 发「字段已 serde 包装」的对象 → serdeMedia 按纯对象**再包一层**，
       且 playlist 是 ARR 包装对象 → (m.playlist||[]).map 抛 TypeError →
       **整个 saveState 序列化崩掉 → 存储永远空**（实测 onMediaOk 打了但 buckets:[]）。
       tab_id 也不传 serde NONE（会被 String() 成 "[object Object]" 桶键，实测落错桶）；
       不传即走 sender.tab.id，实证落对桶。 */
  function report(mpdUrl, dur, tiers, title) {
    const media = {
      cache: 'default',
      discovery_timestamp_ms: Date.now(),
      duration: dur,
      extension: 'mp4',
      filename: '',
      has_drm: false,
      hash: 'media_hash_' + hashOf(mpdUrl),
      initiator: location.href,
      is_youtube: false,
      playlist: tiers.map((t) => ({
        av: { audio: t.audio, video: t.url },
        demuxer: 'mp4',
        quality: { bitrate: t.bw || null, size: t.h ? { height: t.h, width: t.w || 0 } : null },
        size: t.bytes || 0,
      })),
      sent_headers: [],
      supports_byte_ranges: false,
      thumbnail_url: '',
      title: title || document.title || location.hostname,
      /* type=http_playlist（直链列表）而非 mpd_playlist：
         面板 pickStrategy 对 mpd_playlist 会派 mpd_* 解析策略（把 url 当清单解析），
         而本脚本给的每档都是 **完整 mp4 直链**（DASH on-demand BaseURL，与 inline-dash
         规则行同源、已实测可下）→ 必须走 http_playlist 的「直链+音轨配对」分支。 */
      type: 'http_playlist',
    };
    try {
      chrome.runtime.sendMessage({ msg: { name: 'on_media', data: { media } }, channel: CHANNEL });
      window.__cfFbMpdN += 1;
      window.__cfFbMpdLast = { n: window.__cfFbMpdN, dur, tiers: tiers.length, title: (title || '').slice(0, 40) };
    } catch (e) { /* 扩展上下文失效时静默 */ }
  }

  /* ★ 为什么没有 fetch/XHR 页面请求钩子（2026-10-10 实测教训）：
     本脚本原在 MAIN world 装 .mpd 请求钩子 —— 零触发（FB 的 MPD 不走顶层 fetch），
     且 MAIN world **没有 chrome.runtime**，report() 的 sendMessage 直接抛错被
     try/catch 吞掉（实测 myReported 恒 0，而同款 fetch 手动测有 dash_manifests×2）。
     改为 ISOLATED content script（与上游 injected/facebook.js 同 world）：
     同源 fetch(location.href) 实证可用、DOM caption 可读、sendMessage 可用。
     页面请求钩子装在 ISOLATED 里毫无意义（不同 JS realm），故删除；
     载荷路线（scanPagePayload）是唯一且已实证的入口。 */
})();
