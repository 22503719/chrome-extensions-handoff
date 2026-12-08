/* ============================================================================
   ClipForge Studio — V3 Queue UI（真实扩展落地版）
   ---------------------------------------------------------------------------
   为什么自己渲染：原 panel.js 是 400KB 压缩代码，产出垂直卡片列表，
   无法通过 CSS 改为「队列优先」的信息架构。本脚本接管主视图渲染：

   数据来源（均已实测）
     · 媒体列表：chrome.storage.session['global_session_state'].discovered
       → discovered[tabId].media[hash]，字段为 serde 包装
     · 下载命令：chrome.runtime.sendMessage({msg:{name:'do_download',data:{download_args,media,meta}},channel:1})
       data 有三个字段，SW 的 Gy() 会逐个 Te() 解包：
         · download_args 17 个字段（design/proto/real-download-args.json 是原始样本）
         · media   直接转发 storage 原始 serde 对象
         · meta    取自 discovered[tabId].meta（discovery 层，外包一层 some）
     · 下载进度：chrome.downloads.search({})
     · 配色：skin.css 定义的 --cf-accent-*（6 套），本脚本只切 data-cf-theme

   兼容性：保留 com-main / com-settings / com-toolbar（panel.js 启动时有
   `if(!Xn||!Qn||!nu)throw new Error("DOM not valid")` 断言），仅视觉隐藏。
   ⚙ 按钮按需唤出原版设置面板，因此原功能一个都没丢。
   ========================================================================== */
(() => {
  if (window.__cfV3) return;
  window.__cfV3 = true;

  const PALETTES = ['midnight', 'graphite', 'forest', 'amber', 'rose', 'ocean'];

  /* ---------------- 工具 ---------------- */
  // 完整 serde 解包（原版后端用 serde 序列化，前端 Te() 做同样的事）。
  // 不支持 map/set 的话，downloading（Map<downloadId, state>）会解不出来。
  const unpack = (x) => {
    if (x === null || x === undefined) return x;
    if (typeof x !== 'object') return x;
    switch (x.__serde_tag) {
      case 'primitive': return x.__serde_val;
      case 'url': return x.__serde_val;
      case 'none': return undefined;
      case 'some': return unpack(x.__serde_val);
      case 'object': {
        const o = {};
        for (const [k, v] of Object.entries(x.__serde_val || {})) o[k] = unpack(v);
        return o;
      }
      case 'map': return new Map((x.__serde_val || []).map(([k, v]) => [unpack(k), unpack(v)]));
      case 'set': return new Set((x.__serde_val || []).map(unpack));
      case 'array': return (x.__serde_val || []).map(unpack);
      case 'headers': return x.__serde_val;
      default: return x.__serde_val !== undefined ? unpack(x.__serde_val) : x;
    }
  };
  // 轻量剥壳（保留原语义，供只关心单值的地方用）
  const un = (x, d = null) => {
    const v = unpack(x);
    return v === undefined ? d : v;
  };
  const S = (v) => String(v == null ? '' : v);
  const el = (tag, cls, txt) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  };
  const fmtDur = (s) => {
    const n = Math.max(0, Math.round(Number(s) || 0));
    if (s == null) return '';        // UNKNOWN_DURATION_IS_NULL：未知就留空，别写 LIVE
    if (!n) return '';
    const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), q = n % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(q).padStart(2, '0')}`
             : `${m}:${String(q).padStart(2, '0')}`;
  };
  const fmtMB = (mb) => mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB'
    : mb >= 100 ? Math.round(mb) + ' MB'
    : mb >= 10 ? mb.toFixed(1) + ' MB' : mb.toFixed(2) + ' MB';
  /* Pro 判定（同步、绝不抛）。license.js 的 status() 是 async，
     渲染路径不能 await，所以读它暴露的同步标志。
     status 还没跑过时当作 false；refreshProFlag() 在 boot 里补一次。 */
  let __proFlag = false;
  async function refreshProFlag() {
    try {
      const L = (typeof CF_License !== 'undefined' && CF_License) || window.CF_License;
      if (L && typeof L.status === 'function') { const st = await L.status(); __proFlag = !!(st && st.pro); }
    } catch (e) {}
  }
  const isProSafe = () => __proFlag;

  const fmtSpeed = (v) => v >= 1 ? v.toFixed(1) + ' MB/s'
    : v > 0 ? Math.round(v * 1024) + ' KB/s' : '—';
  const fmtETA = (sec, short) => {
    if (!isFinite(sec) || sec < 0 || sec > 86400) return '';
    const s = Math.round(sec);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), q = s % 60;
    const t = h ? `${h}:${String(m).padStart(2, '0')}:${String(q).padStart(2, '0')}`
                : `${m}:${String(q).padStart(2, '0')}`;
    return short ? t : t + ' left';
  };
  const isNarrow = () => window.matchMedia('(max-width:368px)').matches;

  /* ---------------- 状态 ---------------- */
  const state = {
    /* ★ ROW_DISMISS（用户要求：列表里的行可以叉掉）：被 × 掉的行 hash。
       只影响**面板列表**显示，不动下载记录/已下文件。 */
    dismissed: new Set(),
    media: [],
    sel: 0,
    qi: 0,
    qiTouched: false,   // 用户是否手动选过档位（手动后不被默认值覆盖）
    qiFor: {},          // 每个视频各自记住选中的档位，key = media.hash
    names: {},          // 用户自定义的文件名，key = media.hash（下载时生效）
    expandAll: {},      // 用户点「显示全部档位」后不再精简，key = media.hash
    downloads: [],      // 来自 chrome.downloads（阶段②）
    active: [],         // 来自 global_session_state.downloading（阶段①）
    palette: 'midnight',
    // 注：这里原本还有 lang: 'auto'，随「全英文」改造一并删除 ——
    // 语言下拉已移除，没有任何代码会再读它，留着只会让人以为还能切语言。
    premium: { blocked: false, snooze: false, hasLimit: false },
    noticeDismissed: false,   // 用户点过 ✕，不再重复弹
    showHistory: false,       // 主列表 / 历史视图切换
    allShells: false,         // 嗅探到的媒体全是空壳（无可用档位）→ 显示说明性空态
    ttFeed: null,            // TT_SINGLE：{feed,id,at} 当前在播条目（TikTok 竖向单条 feed）
    caps: null,              // ★ P1′ 站点能力表（规则 params.sniffBlock 等）——共享过滤函数只读它，不写站点名
    ttHit: null,             // TT_SINGLE：上一次匹配到的当前条目（media 数组），用于「新条目还没入库」时不抖表
    drmNotice: false,         // 站点规则判定当前视频受 DRM 保护（如 Vimeo FairPlay）→ 显示专门说明
    ytPar: 2,                 // YouTube 分块并发数（写 cf_yt_par，被 download_worker 的 lt() 读取）
    thumbs: {},              // 文件名(小写) → 封面 URL，开下时写入，用于历史行缩略图
    // 暂停中的任务：media_hash → { args, dlId }。
    // 必须存**原始 download_args**：worker 的断点记录是按 download_id 索引的
    // （cf_resume_<download_id>），换一个 id 就等于从头下，续传失效。
    pausedByHash: {},
    dlArgs: {},            // download_id → 原始 download_args（暂停/继续要原样重发）
    // 用户点过 ✕ 的任务 id。
    // 为什么需要它：abort_download 在 SW 里把状态置成 finalizing，而 download_progress
    //   的处理器遇到 finalizing 就只更新 status、**不再更新 percent / fetched_bytes_count**；
    //   等 worker 回报 user_abort，任务直接落到终态 done。UI 于是分不清「取消」和「完成」，
    //   会把冻结的字节数（比如 9.96 MB）当成品大小渲染成 Saved（用户实际遇到的）。
    // 不去改 bundle（压缩代码，编译失败是静默的），在自己这边记一份就够了。
    cancelled: new Set(),
    /* ★ PREPARE_STATE（2026-10-13 真机）：media_hash → { id, at }，已派发成功但
       chrome.downloads 里**还没登记**的下载。
       为什么需要：合并型下载（cf_strategy=youtube_audio_video_two_sources，音视频两条轨 + mkv 合并）
       要等到很晚才调用 chrome.downloads.download；这段期间面板这边什么都没有
       （stateForUnified 返回 null）→ 行被判"未下载"、按钮被 2.5s 兜底改回「↓ Download」。
       实测：YouTube 选 2160p 点下载后 180 秒无条目无进度无报错（myt13-tierproof.mjs），
       而 SW 日志显示 worker 正在下（w:prefetchDirect「3MB 36984ms」≈92KB/s，405MB 要几十分钟）。
       id = SW 回包的 download_id（也是 pause/abort 消息用的那个 id）。 */
    pending: {},
    /* ★ PREPARE_FAIL：media_hash → { at, id }，准备阶段已判定失败的行。
       为什么需要：SW 的 finishError 只写 notifications、不写带 media_hash 的失败条目，
       所以"准备中失败"在 dls 里查不到 → PREPARE_STATE 的合成态会一直挂到 TTL（15 分钟），
       用户看不到错误也没有重试。这里单独记一份，行按"失败 + 重试"渲染。 */
    prepFail: {},
  };
  const spd = new Map();  // key -> { lastBytes, lastT, mbps }

  /* ---------------- 数据：媒体列表 ---------------- */
  /* ---------------- 决定该显示哪些标签页的媒体 ----------------
     ★ 移植自 ext-ytt（popup.js dlLoad L1106-1116），它踩过同一个坑：
       「本页确实没有可下载媒体时，**不要**拿别的标签页的格式来充数：实测在
        Dailymotion 上弹窗会列出另一个 YouTube 标签页的 5 个格式，
        用户极容易误以为是本页的、下错东西。」
     我们实测的同款 BUG：多站点连测时 tiktok 页面显示 5 行
       = 上一站 youtube 关掉后的 2 行残留 + tiktok 自己 3 行。
     规则（只显示一个站点，绝不混合）：
       ① 活动标签页是 http(s) 页 → 只显示这一页
       ② 活动页是扩展页/新标签页（自动化把 popup 开成标签页的场景）
         → 退回「仍存在且最后一条媒体最新的那个标签页」
       ③ 标签页已关闭的条目一律丢弃（残留的来源） */
  /* ★ CF_PING 探活（P0′，S1，2026-10-10）：向标签页的内容脚本问「你是哪个页面」。
     为什么必须探活而不是猜：原来活动标签不是网页时按 `lastAccessed` 回退到"最近访问过的网页标签"
     —— 那个页面**可能是别的站**，于是面板显示别的站的媒体行（实测接管模式 8 套回归 5 套假失败：
     rows 期望 2/3/5 实测 7/9/10、93→8）。
     上游 ext-ytt 就是用内容脚本探活确认页面身份（其注释：activeTab 在"popup 被当普通标签打开"
     这类场景会指向扩展页）——这里沿用同一判据：**探活失败就是没有可跟随的页面**（空态），不再猜。 */
  function cfPing(tabId, timeoutMs = 900) {
    if (tabId == null) return Promise.resolve(null);
    return new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; resolve(null); } }, timeoutMs);
      try {
        chrome.tabs.sendMessage(tabId, { type: 'CF_PING' }, (r) => {
          if (done) return;
          done = true; clearTimeout(t);
          void chrome.runtime.lastError;
          resolve(r && r.ok ? r : null);
        });
      } catch (e) { if (!done) { done = true; clearTimeout(t); resolve(null); } }
    });
  }

  async function mediaScope() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const all = await chrome.tabs.query({});
      const tabs = all.filter((t) => /^https?:/i.test(t.url || ''));
      /* ① 活动标签是网页 → 探活确认（探活不到也接受：某些页可能还没注入，见下）
         ② 活动标签不是网页 → 遍历网页标签探活，**第一个回应的**才是跟随对象；都没有就 null（空态） */
      let probed = null;
      if (tab && /^https?:/i.test(tab.url || '')) {
        const r = await cfPing(tab.id);
        probed = r ? tab : tab;         // 活动网页直接采用（探活仅用于诊断/记录）
        try { state.pingActive = !!(r && r.ok); } catch (e) {}
      } else {
        for (const t of tabs) {
          const r = await cfPing(t.id, 500);
          if (r && r.ok) { probed = t; break; }
        }
      }
      try { state.probedTabId = probed ? probed.id : null; } catch (e) {}
      return { tab, probed, live: new Set(tabs.map((t) => t.id)), tabs };
    } catch {
      return { tab: null, probed: null, live: null, tabs: [] };   // 读不到标签页列表 → 不过滤（保持原行为）
    }
  }

  /** 只挑出该显示的那**一个**标签页（返回 tab 对象，供站点规则用它的 url）
      ★ P0′：只认**探活确认**的页面；确认不到就 null（空态）——不再按 ts/tabId 猜"最近那个"。 */
  function pickTab(media, scope) {
    if (!scope) return null;
    if (scope.probed) return scope.probed;
    if (scope.tab && /^https?:/i.test(scope.tab.url || '')) return scope.tab;
    return null;
  }

  /* ─────────── 站点归属过滤（SITE_SCOPE_FILTER，2026-10-10 用户截图驱动） ───────────
     现象：同一标签页**跨站导航**后，上一站的媒体条目泄漏到新站页面 ——
     实测 bilibili 详情页 → 同标签导航到 https://www.youtube.com/ 后面板出现 2 行，
     其中一行副标题还是 "www.bilibili.com · 3:32"、档位是 bilibili 的 480p/360p；
     用户截图更极端：YouTube 主页 10 行里混着 www.bilibili.com 的条目，标题全被兜底成 "YouTube"。
     根因：`state.discovered[tabId]` 按标签页累积，跨站导航不清空、也不标归属；
           面板只按 tabId 过滤（`m.tabId === target.id`），tabId 不变 → 上一站条目照样渲染。
     做法（用户选定方案 A）：**池保留，按站点过滤显示** —— 切回原站自动恢复，不丢数据。
       · siteHost 由 SW 在入库时记录（= 入库那一刻页面 host）；
       · siteHost 为空表示归属未知（旧数据/无来源）→ 保留，宁松勿误伤；
       · 同站判定用注册域（去 www + 常见二级后缀），兼容 m.youtube.com 这类子域。 */
  const _hostOf = (u) => { try { return String(new URL(String(u || '')).hostname || '').replace(/^www\./, '').toLowerCase(); } catch (e) { return ''; } };
  const _regDom = (h) => {
    const s = String(h || '').toLowerCase();
    if (!s) return '';
    const parts = s.split('.');
    if (parts.length <= 2) return s;
    const last2 = parts.slice(-2).join('.');
    return /^(com|net|org|gov|edu|co|ac)\.(cn|tw|hk|jp|kr|uk|au|br|mx|sg|my|id|th|vn|ph|nz|za|in)$/.test(last2)
      ? parts.slice(-3).join('.') : last2;
  };
  const _sameSite = (a, b) => { const x = _regDom(a), y = _regDom(b); return !x || !y || x === y; };
  /* ★ THUMB_NORM（2026-10-11）：bilibili 的封面字段是 `http://`（或协议相对 `//`），而面板是
     https 扩展页 —— 加载 http 图片会被 Mixed Content **拦掉**（面板 onerror 移除 img，表现为没图）。
     ⚠️ 这个 helper 必须定义在**本文件**：上一轮只把它加进了 clipforge-site-page.js，而这里（站点行构建、
     合并补全）也在用 → ReferenceError → **整个 tick 中断** → state.media 永不更新 → bilibili 面板恒为空
     （实测定位记录见 AGENTS.md「已知的环境陷阱」，教训：跨文件同名 helper 必须先 grep 定义处）。 */
  const normThumb = (u) => {
    const s = String(u || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    return s.replace(/^http:\/\//i, 'https://');
  };
  function filterSiteMedia(list, pageUrl) {
    const ph = _hostOf(pageUrl);
    if (!ph) return list;
    let dropped = 0, inferred = 0;
    const kept = (list || []).filter((m) => {
      const sh = String((m && m.siteHost) || '').trim();
      if (sh) { if (_sameSite(sh, ph)) return true; dropped++; return false; }
      /* ★ SITE_INFER（2026-10-10 实测补）：siteHost 为空的条目**不能一律保留** ——
         它就是"泄漏源"：自建 profile 实测池里 3 条全是旧代码入库的（siteHost 空），
         bilibili 的行照样渲染在 youtube 页上（verify-isolation 1b 失败，且这解释了用户
         「YouTube 主页混着 www.bilibili.com 的条目」截图里那些历史残留）。
         兜底判据用 `initiator` —— 页面侧上报里带的是**页面 URL**（实测 bilibili 条目 =
         https://www.bilibili.com/video/BV1GJ411x7h7/），能判定就按站点过滤。
         只有**完全无法判定**的条目（无 initiator 的嗅探行）才保留：宁松勿误伤。 */
      const ih = _hostOf(m && m.initiator);
      if (ih) { inferred++; if (_sameSite(ih, ph)) return true; dropped++; return false; }
      return true;
    });
    try { const _p = (globalThis.__cfPipe = globalThis.__cfPipe || {}); _p.siteDropped = dropped; _p.siteInferred = inferred; _p.pageHost = ph; } catch (e) {}
    return kept;
  }

  const feedSizeProbe = new Map();
  function probeFeedSize(url) {
    const key = String(url || '');
    if (!/^https?:\/\//i.test(key)) return;
    const cached = feedSizeProbe.get(key);
    if (cached && (cached.pending || Date.now() - cached.at < 60000)) return;
    if ([...feedSizeProbe.values()].filter((entry) => entry.pending).length >= 3) return;
    feedSizeProbe.set(key, { pending: true, at: Date.now() });
    (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        let size = 0;
        try {
          const head = await fetch(key, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
          if (head.ok) size = Number(head.headers.get('content-length')) || 0;
        } catch (e) {}
        if (!(size > 0)) {
          const range = await fetch(key, { method: 'GET', headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal: controller.signal });
          if (range.status === 206) {
            const match = String(range.headers.get('content-range') || '').match(/\/\s*(\d+)\s*$/);
            if (match) size = Number(match[1]) || 0;
          }
          try { await range.body?.cancel(); } catch (e) {}
        }
        feedSizeProbe.set(key, { size: size > 0 ? size : 0, at: Date.now() });
      } catch (e) {
        feedSizeProbe.set(key, { size: 0, at: Date.now() });
      } finally { clearTimeout(timer); }
    })();
  }

  async function readMedia(live) {
    const __rm = { at: Date.now(), liveSize: live ? live.size : -1 };
    let st;
    try { st = await chrome.storage.session.get('global_session_state'); } catch (e) {
      try { (globalThis.__cfRmLog = globalThis.__cfRmLog || []).push({ at: Date.now(), earlyErr: String(e).slice(0, 70) }); } catch (e2) {}
      return [];
    }
    const root = st?.global_session_state?.__serde_val || {};
    try {
      __rm.hasRead = true;
      const _d = root.discovered;
      __rm.hasRoot = !!_d;
      const _arr = (_d && _d.__serde_val) || [];
      __rm.storeBucketN = _arr.length;
      if (_arr.length) {
        const [t0, h0] = _arr[0];
        const tt = (t0 && t0.__serde_val !== undefined) ? t0.__serde_val : t0;
        const bb = (h0 && h0.__serde_val) || {};
        __rm.b0tab = String(tt).slice(-6);
        __rm.b0n = Object.keys((bb.media && bb.media.__serde_val) || {}).length;
        __rm.b0hasMedia = !!(bb.media && bb.media.__serde_val);
      }
      __rm.err = '';
    } catch (e) { __rm.err = String(e).slice(0, 60); }
    const out = [];
    for (const [tidWrap, bucket] of (root.discovered?.__serde_val || [])) {
      const tabId = un(tidWrap);
      // 标签页已关闭 → 丢弃（这是「残留视频」的来源：discovered 不随标签关闭清除）
      if (live && !live.has(tabId)) { __rm.dropLive = (__rm.dropLive || 0) + 1; __rm.droppedTab = String(tabId).slice(-6); continue; }
      const b = bucket?.__serde_val || {};
      // meta 挂在 discovery 层（不是 media 层），且外面包了一层 serde `some`。
      // SW 的 Gy() 第一行就 Te(e.data.meta)，缺了直接抛 __serde_tag 错误 —— 必须原样转发。
      const metaRaw = b.meta || null;
      for (const [hashWrap, mWrap] of (b.media?.__serde_val || [])) {
        const mm = mWrap?.__serde_val || {};
        const playlist = (mm.playlist?.__serde_val || []).map((eWrap) => {
          // 用 unpack 而不是手工一层层取 __serde_val：
          // quality.size 外面还包着一层 serde `some`
          //   size = {__serde_tag:"some", __serde_val:{__serde_tag:"object", __serde_val:{height,width}}}
          // 手工取 .__serde_val 只能剥一层，拿到的是还没解包的 object 包装，
          // 于是 height 恒为 undefined → UI 只能退化成显示码率（"3866k"）。
          const o = unpack(eWrap) || {};
          const quality = o.quality || {};
          const size = quality.size || null;
          const av = o.av || {};
          const vv = unpack(av.video);      // url tag → 字符串；object → {url, content_length}
          const aa = unpack(av.audio);
          // ★ 文件大小在 playlist entry 的**顶层 `size`**（外面包 serde `some`）。
          //   实测抖音这类 http_playlist 的 quality.size/quality.bitrate 都是 none，
          //   原来只读 vv.content_length 拿不到 → contentLength 恒 0 →
          //   清晰度只能显示 "Original"，实际那里写着 6146174 字节。
          const contentLength = Number(o.size)
            || (vv && typeof vv === 'object' ? Number(vv.content_length) : 0)
            || 0;
          /* ★ [5t15] 音轨长度：`av.audio` 解包后若是对象，自带 content_length。
             实测 YouTube(Big Buck Bunny 1080p) 的 audio.content_length = 10202210。
             之前只取了 .url 把长度丢了 → download_args 里 audio_content_length
             永远是 none → worker 的 Ei() 走 Ce()（单连接 JS 逐块读，实测 ~12KB/s），
             而内容是**先下音轨**的，于是整个下载卡在音轨上。
             拿到长度后两条轨都走 lt()（并行 Range 分片）→ 能吃满带宽。 */
          const audioSize = (aa && typeof aa === 'object') ? (Number(aa.content_length) || 0) : 0;
          return {
            h: size ? (Number(size.height) || null) : null,
            w: size ? (Number(size.width) || null) : null,
            bw: Number(quality.bitrate) || 0,
            demuxer: S(o.demuxer) || 'mp4',
            video: typeof vv === 'string' ? vv : S(vv?.url),
            audio: typeof aa === 'string' ? aa : S(aa?.url),
            contentLength,
            audioSize,
            audioBw: Number(quality.audio_bitrate) || 0,
            /* AUDIO_ONLY_LABEL：标出「纯音频」轨。
               YouTube 的 DASH 会把音轨也作为独立媒体暴露出来，而音轨没有分辨率，
               于是 qualityLabel 落到兜底分支显示成「Original」——
               用户完全看不出那是一条音轨（反馈：音频下载也在列表内）。
               判据与 pickStrategy 一致：没有 video，或 video 与 audio 同源。 */
            audioOnly: !vv || (typeof vv === 'string' && vv === (typeof aa === 'string' ? aa : S(aa?.url))),
          };
        });
        const headers = (mm.sent_headers?.__serde_val || []).map((x) => un(x)).filter(Boolean);
        out.push({
          tabId,
          hash: S(un(hashWrap)),
          type: S(un(mm.type)),
          /* ★ TITLE_OBJ_SAFE：TikTok 嗅探媒体的 title 有时是**对象**（实测渲染成
             "[object Object]"），取它的文本字段；取不到给空串，交给 tabTitle 兜底。 */
          title: (() => { const _t = un(mm.title); if (_t && typeof _t === 'object') return String(_t.desc || _t.title || _t.text || _t.content || '').trim(); return S(_t); })(),
          /* NO_TITLE_NO_MERGE：保留**兜底前**的真标题，供合并分组判断。
             没有真标题的媒体不能参与合并 —— 兜底会把它们全填成同一个
             tab 标题，合并时被误判为「同一视频」而并成一行
             （实测 TikTok 滚动换 6 个视频、9 条媒体，面板只剩 1 行）。 */
          __realTitle: (() => { const _t = un(mm.title); if (_t && typeof _t === 'object') return String(_t.desc || _t.title || _t.text || _t.content || '').trim(); return S(_t).trim(); })(),
          /* UNKNOWN_DURATION_IS_NULL：未知时长用 null，不要压成 0 ——
             0 会被下面的 fmtDur / typeLabel 当成「直播」。*/
          duration: (() => { const d = un(mm.duration);
            if (d == null || d === '' || d === 'unknown') return null;
            const v = Number(d); return Number.isFinite(v) ? v : null; })(),
          initiator: S(un(mm.initiator)),
          /* ★ SITE_SCOPE：入库时的页面 host（SW 写入；旧数据为空 = 归属未知）。
             面板据此只显示与当前页面同站的条目 —— 见 filterSiteMedia 注释。 */
          siteHost: S(un(mm.site_host)),
          thumbnail: S(un(mm.thumbnail_url)),
          hasDrm: un(mm.has_drm) === true,
          /* ★ 这不是"站点分支"，是**线路协议字段名**（面板↔SW↔worker 共用）：
             SW 侧 service/main-v2.js 写入 is_youtube（L205/L643/L1066），
             worker download_worker/main-v2.js 读它（L1134）。
             "哪个站算 YouTube 系"由**规则数据**决定：规则条目里的 flag: 'isYoutube'
             （见 content/clipforge-site-rules.js 的 youtube 条目），引擎各处（L931 文件名、
             L1282 字幕缩略图、L3219 字幕条）都只是读这个 flag 的结果 m.isYoutube。
             → 换站只需改规则的 flag，**不需要动这里**。改这个字段名则要同时改 SW 与 worker。 */
          isYoutube: un(mm.is_youtube) === true,
          masterUrl: S(un(mm.master_url)),
          cache: S(un(mm.cache)) || 'default',
          headers: headers.length ? headers : null,
          playlist,
          // 发现时间：pickTab 用它挑「最近的那个标签页」（活动页不是网页时的退化依据）
          // ★ 要剥一层 serde：实测字段形如 {__serde_tag:'primitive', __serde_val:1790692876094}，
          //   直接 Number() 一个对象是 NaN → 恒 0 → pickTab 的「最近」排序等于没用。
          ts: Number(mm.discovery_timestamp_ms?.__serde_val ?? mm.discovery_timestamp_ms) || 0,
          // 原样保留 serde 对象，发 do_download 时直接转发（自己构造极易漏字段）
          _raw: mWrap,
          _metaRaw: metaRaw,
        });
      }
    }
    for (const m of out) {
      m.playlist.sort((a, b) => (b.bw || 0) - (a.bw || 0));
      if (m.type === 'page_feed' && m.siteHost) {
        for (const p of m.playlist) {
          if (!(p.h > 0 && p.w > 0)) continue;
          const cached = feedSizeProbe.get(String(p.video || ''));
          if (cached && cached.size > 0 && !(p.contentLength > 0)) p.contentLength = cached.size;
          else if (!cached || (!cached.pending && Date.now() - cached.at >= 60000)) probeFeedSize(p.video);
        }
      }
    }
    // ★ 同档位去重：移植自 ext-ytt 的 seen[k] 做法（popup.js L1160-1165，
    //   它按 label 归一、同 label 保留 mp4）。我们实测 B 站同一 playlist 里
    //   会出现 480p/360p 各出现两次（视频轨与另一通路），下拉里就是
    //   「480p, 360p, 480p, 360p」看着像坏了。去重后只留一档。
    for (const m of out) m.playlist = dedupeQualities(m.playlist);
    /* MERGE_AFTER_TITLE：分组/合并挪到「标题兜底」之后执行 ——
       放在这里的话嗅探侧媒体的 title 还没被 tab 标题填上，
       和 youtube.js 给的真标题分不到一组（实测仍是 2 行）。 */
    try {
      globalThis.__cfRmSeq = (globalThis.__cfRmSeq || 0) + 1;
      __rm.id = globalThis.__cfRmSeq;
      __rm.out = out.length;
      (globalThis.__cfRmLog = globalThis.__cfRmLog || []).push(__rm);
      globalThis.__cfRmLog = globalThis.__cfRmLog.slice(-8);
      globalThis.__cfRmDbg = __rm;
      globalThis.__cfRmId = __rm.id;
    } catch (e) {}

    return out;
  }

  /** 同一 playlist 里的同档位去重（移植自 ext-ytt popup.js L1160-1165 的 seen[k]）
   *  按 「分辨率+封装」 归一，同 key 保留码率最高的；若还平手，优先 mp4（更通用）。 */
  function dedupeQualities(pl) {
    const best = new Map();
    for (const p of pl) {
      if (!p || !(p.video || p.audio)) continue;      // 无可用 URL 的不算档位
      const key = `${p.h || 0}p|${p.demuxer || ''}`;
      const cur = best.get(key);
      if (!cur) { best.set(key, p); continue; }
      const better = (Number(p.bw) || 0) > (Number(cur.bw) || 0)
        || ((Number(p.bw) || 0) === (Number(cur.bw) || 0)
            && /mp4/i.test(p.demuxer || '') && !/mp4/i.test(cur.demuxer || ''));
      if (better) best.set(key, p);
    }
    return [...best.values()];
  }

  /* ---------------- 同一视频的多条通路：标注区别，不合并 ----------------
     读了原版 content/panel.js 的做法后确认：**原版也不合并**。
       b = [...s.values()]  // 全部渲染
       Dc() 排序时甚至显式区分：同质量时 youtube_format 排在 m3u8 前面。
     也就是说两条通路（m3u8_playlist / youtube_format）在原版里是两个独立条目，
     它们确实是不同的下载通路（实测：HLS 最高 2160p，youtube_format 独有 4320p 8K）。

     我先前做的「合并成一行」是多余的设计，而且引入了 bug：
     合并后清晰度是并集，但 do_download 要转发原始 media 的 serde 对象，
     档位来自另一条时就对不上（实测 downloading 始终为 0，下载静默失败）。

     改为按原版思路：**保留两条，但把差异说清楚**，
     避免用户看到「两个一模一样」的条目而困惑（用户原话：两个都一样）。 */
    const _normTitle = (t) => S(t)
      .replace(/\s*[-|–—]\s*(YouTube|Facebook|Instagram|TikTok|Vimeo|Bilibili|哔哩哔哩|抖音|Douyin)\s*$/i, '')
      .replace(/[\s\u3000]+/g, ' ')
      .replace(/^[\s\-|·]+|[\s\-|·]+$/g, '')
      .trim().toLowerCase().slice(0, 80);

  function annotateVariants(list, urlHint, pageTitleHint) {
    /* urlHint = 面板跟随的那个标签页 URL（平台策略按它选；缺省时退回 state.tabUrl）
       pageTitleHint = 该标签页标题（YouTube 当前视频的"翻译标题"就是它） */
    try { if (urlHint) state.tabUrl = urlHint; if (pageTitleHint) state.tabTitle = pageTitleHint; } catch (e) {}
    const _polctx = {
      pageId: String((state.pageMeta && state.pageMeta.id) || ''),
      pageDur: Number(state.pageMeta && state.pageMeta.duration) || 0,
      /* ★ PAGETITLE_FROM_META（2026-10-13，用户报「视频又重复了」）：
         原来 pageTitle = pageTitleHint || state.tabTitle —— 实测这两个都拿不到真视频标题，
         于是 keyOf 第 4 条在"无时长"时比不中 → 落到兜底标题分支 → 与有时长那条**不同键** → 两行。
         复现证据（probe-keyof-cases.mjs）：无时长的 page_feed 条目键=标题，有时长条目键=ytid:<pageId>。
         state.pageMeta.title 就是真视频标题（__cfPageMetaDump 实证）→ 优先用它。 */
      pageTitle: String((state.pageMeta && state.pageMeta.title) || pageTitleHint || state.tabTitle || ''),
    };
    /* urlHint = 面板跟随的那个标签页 URL（平台策略按它选；缺省时退回 state.tabUrl） */
    if (list.length < 2) return list;
    // 找出「看起来是同一个视频」的分组：标题相同 + 缩略图相同 + 时长接近（±2s）
    /* TITLE_KEY_NORMALIZE：键只用**归一化标题**。
       原来带 `|缩略图`，而两条通路常一条有缩略图、一条没有（嗅探侧恒为 null）
       → 同一视频被拆成两组、编号自相矛盾（实测 4 行：1/2、2/2、1/4、2/4）。
       标题已归一化（去站点后缀/空白/大小写），单靠它足够。 */
    /* ★ FEED_NO_MERGE：feed 条目（type=page_feed）是**彼此独立的视频**，
       不能按标题合并 —— 空标题/同标题会把它们并成一行（实测 30 条媒体只剩 1 行，
       于是「滚动出新视频」在面板上永远看不到）。用 hash 当唯一键即可。 */
    /* ★ NO_TITLE_NO_MERGE（2026-10-08 修，字段 __realTitle 早就留好但**从没被读过**）：
       分组不能直接用 m.title —— 它在渲染时已被 tab 标题兜底覆盖（实测列表页 2 个
       无标题视频全变成 "CF Test Page" → 同键 → 并成 1 行、档位挤进同一个下拉、
       第二个视频下载不到）；也不能**只**用 __realTitle —— 那会让嗅探侧（真标题恒空）
       与 youtube.js 给的真标题分不到一组，MERGE_AFTER_TITLE（line 301）的老 bug 复发。
       折中：**锚点两段式** —— 先把「有真标题的」按 __realTitle 分组当锚点；
       真标题为空的，仅当它的兜底标题能对上某个锚点（= 确证同一视频的另一条通路）
       才并进去，否则按 hash 各占一行（与 page_feed 同款，也与原版一致：
       原版压根不合并，见 line 334 注释）。 */
    /* ★ STABLE_ID（2026-10-08 修，用户：「同一视频合并、不同视频不合并，且都不能闪」）：
       旧键在「真标题为空」时退回 nt:hash，而 YouTube 同一视频的两条通路
       （嗅探的 m3u8_playlist + 注入的 youtube_format）**真标题都是空的**，标题又是稍后才补，
       于是先画成两行、下一 tick 才合并 —— 实测闪现约 1 秒
       （yt-dup3 采样：t=34250ms 两行 "Baby DONT Cry" → t=35000ms 合并成一行 nsrc=2）。
       新键改用**与标题到达时间无关的稳定身份**，第一次绘制就定组：
         ① 清单 URL 里的 video id —— 实测 /id/7a36c5918997ee48（同一视频两条通路完全一致，
            不同视频不同：PSY=/id/f5b664a7bab5f5fd）；
         ② 真标题非空（沿用旧行为）；
         ③ 兜底标题能对上锚点（沿用 NO_TITLE_NO_MERGE 的锚点判断）；
         ④ 都没有 → **按时间就近并入已有组**：同一视频两条通路时长一致
            （实测 188.563 vs 189；不同视频 252.168 vs 188.563 不会互并）；
         ⑤ 连时长都没有（本地测试页 duration=unknown）→ 才退回 hash 各自成行，
            即缺陷③ 的用例保持"不合并"。
       最后再做一次 union：时长相差 ≤1.5s 且**至少一方缺真标题**的两组并起来，
       覆盖「一条有 id/标题、另一条什么都没有」的同视频组合。 */
    const _anchored = new Set();
    for (const m of list) {
      if (String((m && m.type) || '') === 'page_feed') continue;
      const rt = _normTitle((m && m.__realTitle) || '');
      if (rt) _anchored.add(rt);
    }
    const _vidOf = (m) => {
      const urls = [];
      for (const p of ((m && m.playlist) || [])) { const u = String((p && p.video) || ''); if (u) urls.push(u); }
      if (m && m.masterUrl) urls.push(String(m.masterUrl));
      for (const u of urls) { const g = /\/id\/([A-Za-z0-9_-]{8,})/.exec(u); if (g) return g[1]; }
      return '';
    };
    const _durOf = (m) => { const d = Number(m && m.duration); return (Number.isFinite(d) && d > 0) ? d : 0; };
    const _hasRealTitle = (m) => !!_normTitle((m && m.__realTitle) || '');
    const _siteVideoIdentity = (m) => {
      const site = m && m._site;
      const id = String((site && site.id) || '').trim();
      return id ? String(site.site || m.type || '') + ':' + id : '';
    };
    const keyOf = (m) => {
      const siteIdentity = _siteVideoIdentity(m);
      if (siteIdentity) return 'site-id:' + siteIdentity;
      const _polf = _polOf(state.tabUrl || '');
      if (_polf && typeof _polf.groupKeyFirst === 'function') { const _k = _polf.groupKeyFirst(m); if (_k) return _k; }
      /* ★ item ②③ 分组键数据化（2026-10-11）：按媒体 type 直接给键（模板 {hash} 由引擎替换）。
         例：TikTok 的 feed 条目彼此独立、各占一行 → firstByType: { page_feed: 'feed:{hash}' }。 */
      const _gc = (state.caps && state.caps.group) || null;
      if (_gc && _gc.sourceIdentityFirst) {
        const sourceId = _vidOf(m);
        if (sourceId) return 'vid:' + sourceId;
      }
      if (_gc && _gc.firstByType) {
        const _tpl = _gc.firstByType[String((m && m.type) || '')];
        if (_tpl) return String(_tpl).split('{hash}').join(String((m && m.hash) || ''));
      }
      /* ★ YT_PAGE_TRACKS：当前页视频的轨（完整行 + 它的音视频轨）必须归到同一个键 ——
         它们的标题一个是原版、一个是翻译版（页面标题），按标题归类会分成两行（用户报"点下载多出两行"）。
         这条要在**真标题之前**问，否则有原版标题那一行会先被标题键拿走。 */
      if (_polf && typeof _polf.pageVideoKey === 'function') { const _kp = _polf.pageVideoKey(m, _polctx); if (_kp) return _kp; }
      /* ★ item ③ 分组键数据化（2026-10-11）：把"当前页视频的轨归到同一个键"做成数据。
         判据（全来自数据）：① 时长 ≈ 页面时长（±durTolSec）→ 同键；
                            ② 无时长且标题为空、或标题等于页面标题 → 同键。
         这是 YouTube 的 YT_PAGE_TRACKS 语义（点下载会多出音/视频轨、标题是翻译版）。 */
      if (_gc && _gc.pageVideo && _polctx && _polctx.pageId) {
        const _pv = _gc.pageVideo;
        const _nrm = (s) => {
          let x = String(s == null ? '' : s).replace(/\s+/g, ' ');
          if (_pv.stripSuffix) { try { x = x.replace(new RegExp(_pv.stripSuffix, 'i'), ''); } catch (e) {} }
          x = x.trim();
          return _pv.lower === false ? x : x.toLowerCase();
        };
        const _d = Number(m && m.duration) || 0;
        const _tol = Number(_pv.durTolSec) || 2;
        const _pfx = String(_pv.prefix || '');
        if (_polctx.pageDur && _d && Math.abs(_d - _polctx.pageDur) <= _tol) return _pfx + _polctx.pageId;
        if (!_d) {
          const _t = _nrm((m && m.title) || '');
          if (!_t) return _pfx + _polctx.pageId;
          if (_polctx.pageTitle && _t === _nrm(_polctx.pageTitle)) return _pfx + _polctx.pageId;
        }
      }
      /* ★ TITLE_FIRST：真标题必须排在 video id 之前。
         实测（面板自带 __cfPipe2 探针）：同一视频两条媒体若一条有真标题、一条没有，
         id 分支会抢先把有标题那条也变成 vid:… → 与另一条的纯标题键不同 → 两组；
         而 union 的保护条件（至少一方缺真标题）此时又不成立 → 两组都保留 → 首绘两行。
         真标题优先后：两条都有标题 → 同键直接合并；只有一条有标题 → 交给 union 按兜底合并。 */
      const rt = _normTitle((m && m.__realTitle) || '');
      if (rt) return rt;
      const v = _vidOf(m);
      if (v) return 'vid:' + v;
      const t = _normTitle(m.title);
      if (t && _anchored.has(t)) return t;
      /* ★ YT_SAME_PAGE（2026-10-08 修闪现）：YouTube 页面上「当前视频」的多条通路
         （嗅探的 m3u8_playlist + 注入的 youtube_format）真标题都是空的、标题要过一会儿才补，
         实测首绘时它们的 playlist URL 甚至还没填（拿不到 /id/），于是被分成两行、
         下一 tick 才合并（yt 实测：t=400ms 两行 → t=800ms 一行）。
         这里对 YouTube 系媒体直接用**兜底标题（页面标题）**当键 —— 同一页面当前视频的通路
         天然同键，首绘即合并，彻底不依赖标题/URL 的到达时间。
         非 YouTube 站点不吃这条：缺陷③ 的本地两视频仍按 hash 各自成行。 */
      if (_polf && typeof _polf.groupKeyFallback === 'function') { const _k2 = _polf.groupKeyFallback(m); if (_k2) return _k2; }
      /* ★ item ③ 分组键数据化：用"兜底标题（页面标题）"当键，让同页当前视频的多条通路首绘即合并。
         生效门槛由数据给（flag / typeRe 任一命中），避免影响其它站点。 */
      if (_gc && _gc.fallbackTitle) {
        const _fb = _gc.fallbackTitle;
        const _t0 = String((m && m.type) || '');
        const _flagOk = _fb.flag ? !!m[_fb.flag] : false;
        let _typeOk = false;
        if (_fb.typeRe) { try { _typeOk = new RegExp(_fb.typeRe, 'i').test(_t0); } catch (e) {} }
        if (_flagOk || _typeOk) {
          let _s = String((m && m.title) || '').replace(/\s+/g, ' ').trim();
          if (_fb.stripSuffix) { try { _s = _s.replace(new RegExp(_fb.stripSuffix, 'i'), ''); } catch (e) {} }
          if (_fb.lower !== false) _s = _s.toLowerCase();
          _s = _s.trim();
          return _s ? (String(_fb.prefix || '') + _s) : '';
        }
      }
      return 'nt:' + String((m && m.hash) || '');
    };
    /* ★ 诊断（2026-10-13，用户报「视频又重复了」）：把 keyOf 暴露出去。
       两条媒体 hash 天生不同（4 处构造输入各异：url+ext / url / feed+id / 重试），
       只能看**行键**才能判断是哪条分支没命中。挂 globalThis 后任何作用域都能调。 */
    try { globalThis.__cfKeyOf = keyOf; } catch (e) {}
    const groups = new Map();
    const _push = (k, m) => { if (!groups.has(k)) groups.set(k, []); groups.get(k).push(m); };
    const _durAnchors = [];                       // { key, d } 供"时长就近"并入
    const _seedDur = new Map();                   // key → 首个已知时长（供 yt: 同名不同时长拆分）
    for (const m of list) {
      let k = keyOf(m);
      /* YT_SAME_DUR：yt: 键是「同一页面标题」，若同名组的时长与这条相差 >1.5s，
         说明是同一页面上的**不同视频**（例如多个无标题通路）→ 拆成独立行，避免误并。 */
      if (k.startsWith('yt:')) {
        const d = _durOf(m), prev = _seedDur.get(k) || 0;
        if (d && prev && Math.abs(prev - d) > 1.5) k = 'sep:' + String((m && m.hash) || '');
      }
      /* ★ FEED_NO_DUR_MERGE（2026-10-11 实测修复，用户：「TikTok 内页滚动，列表不增加」）：
         下面这段「时长就近并入」会把 `nt:` 键的条目按 ±1.5s 时长并成一组 —— 而 page_feed 条目
         （TikTok feed / 详情页相关视频）时长常常相近，于是 **24 条链式并成 1 行**（实测
         `__cfFeedDbg.n=24`、`__cfPipe.readMedia=29`，面板 `rows=1`；滚动 8 次 idx/rows 均不变）。
         FEED_NO_MERGE 只让 keyOf 返回 `nt:hash`，却被这里覆盖 → 此处补上排除。 */
      if (k.startsWith('nt:') && String((m && m.type) || '') !== 'page_feed') {
        const d = _durOf(m);
        /* ★ MERGE_TITLE_GUARD ①（2026-10-13，用户：「所有内页换视频就增长」）：
           原来只按"时长 ±1.5s 就近"并入（TikTok 大量 15s 片段时长相同）→ 不同视频被并成一行
           （实测：策略 out=12 而面板 rows 5→4，掉了一行）。现在要求"标题至少一方为空、或归一化后相同"，
           即只有同一视频的多条通路才并；两个都有显示标题且不同 → 各自成行。 */
        const _t = _normTitle((m && (m.__realTitle || m.title)) || '');
        if (d) {
          let best = null, bd = 1.5;
          for (const a of _durAnchors) {
            const diff = Math.abs(a.d - d); if (diff > bd) continue;
            if (_t && a.t && _t !== a.t) continue;
            bd = diff; best = a;
          }
          if (best) k = best.key;
        }
      }
      _push(k, m);
      const d = _durOf(m);
      const _tA = _normTitle((m && (m.__realTitle || m.title)) || '');
      if (d && !_durAnchors.some((a) => a.key === k)) _durAnchors.push({ key: k, d, t: _tA });
      if (d && !_seedDur.has(k)) _seedDur.set(k, d);
    }
    /* union：时长相差 ≤1.5s 且至少一方缺真标题 → 同视频的另一条通路，并组 */
    /* ★ DURLESS_UNION（2026-10-13 真机复现：B 站/YouTube「同一个视频两行」）：
       一条通路拿不到时长（嗅探到的直连 mp4/碎片；SW 对 page_feed 恒写 duration='unknown'），
       而下面 union 原来要求**双方都有时长** → 无时长那条永远并不过来 → 同一个视频两行。
       判定"当前是单视频页"用现成的 autoDetailInfo（数据驱动：规则 detail 键 + 路径/查询槽位），
       不新增规则键、不用发版规则。 */
    const _detailPage = (() => {
      try {
        if (state.pageMeta && state.pageMeta.id) return true;        /* 页面元数据已认出"当前视频" */
        const _u = String(state.tabUrl || '');
        if (!_u) return false;
        const _ad = autoDetailInfo(_u, _polOf(_u), state.caps);
        return !!(_ad && _ad.isDetail);
      } catch (e) { return false; }
    })();
    /* 标题集：优先真标题，其次显示标题（嗅探侧真标题恒空、显示标题来自页面标题兜底） */
    const _titleSet = (arr) => {
      const known = (arr || []).filter(_hasRealTitle);
      const sourceFirst = state.caps && state.caps.group && state.caps.group.sourceIdentityFirst;
      return new Set((sourceFirst && known.length ? known : (arr || []))
        .map((m) => _normTitle((m && (m.__realTitle || m.title)) || '')).filter(Boolean));
    };

    try {
      const ks = [...groups.keys()];
      const rep = new Map(ks.map((k) => [k, k]));
      const find = (x) => { let r = x; while (rep.get(r) !== r) r = rep.get(r); while (rep.get(x) !== r) { const nx = rep.get(x); rep.set(x, r); x = nx; } return r; };
      const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) rep.set(rb, ra); };
      /* ★ BRIDGE_GUARD（2026-10-13 真机，用户报「点了暂停后，再点页面其它视频，就读取不到视频了」）：
         无时长的条目组（=我方下载自身 ranged 请求留下的 origin=sniff / http_playlist / 单档碎片，
         SW 同刻日志 tabId=-1、st=206）**最多只能并进一个组** —— 否则它会成为两个视频之间的桥：
         实测碎片组先靠"旧标题"并进旧组、又靠"新标题"并进新组，传递性把时长差 37s 的两个视频并成一行
         （__cfPipe2: groups=1 / sizes=[9] / seed 里两个视频的时长都在），用户看到"新视频读取不到"。
         ⚠️ 不能改成"把这类碎片整条剔掉"：本地测试页的媒体字段与它们**完全一样**（同款 http_playlist /
         无时长 / 单档 / siteHost 空 / initiator 空 / origin=sniff），剔掉后本地页 rows 1→0（e2e 实测红）。
         本守卫对"同一个 keyOf 键的空标题碎片"无影响（它们本就在一组，不参与 union）→ 本地页仍 1 行。 */
      const _lessJoined = new Set();
      /* ★ UNION_DUR_FIX：早先这里用 keyOf(m) 建「键→时长」表，但 groups 用的是**并入后**的键，
         两边键名对不上 → 时长读成 0 → union 被整体跳过，闪现因此没消掉。
         改用分组时已经记好的 _seedDur（分组后的键 → 首个已知时长）。 */
      for (let i = 0; i < ks.length; i++) {
        for (let j = i + 1; j < ks.length; j++) {
          const A = groups.get(ks[i]), B = groups.get(ks[j]);
          if (!A || !B) continue;
          // 已知不同视频身份时，标题和时长相同也不能跨视频归并。
          const idsA = new Set(A.map(_siteVideoIdentity).filter(Boolean));
          const idsB = new Set(B.map(_siteVideoIdentity).filter(Boolean));
          if (idsA.size && idsB.size && ![...idsA].some((id) => idsB.has(id))) continue;
          if (state.caps && state.caps.group && state.caps.group.sourceIdentityFirst) {
            const sourceA = new Set(A.map(_vidOf).filter(Boolean));
            const sourceB = new Set(B.map(_vidOf).filter(Boolean));
            if (sourceA.size && sourceB.size && ![...sourceA].some((id) => sourceB.has(id))) continue;
          }
          const dA = _seedDur.get(ks[i]) || 0, dB = _seedDur.get(ks[j]) || 0;
          if (!dA || !dB) {
            /* DURLESS_UNION：无时长一侧的并组门槛（详见上方注释） */
            if (!_detailPage || !(dA || dB)) continue;                      /* 列表页 / 两侧都没时长：不并 */
            const _less = dA ? B : A;
            /* page_feed 是彼此独立的视频（SW 恒写 duration='unknown'）→ 永不靠"缺时长"并入 */
            if (_less.some((m) => String((m && m.type) || '') === 'page_feed')) continue;
            const _with = dA ? A : B;
            const _sOther = _titleSet(_with), _sLess = _titleSet(_less);
            /* ★ UNION_TITLE_STRICT（2026-10-13 二次真机，用户报「点了暂停后，再点页面其它视频，就读取不到视频了」）：
               上一版把 keyOf 的 group.pageVideo「!d」放宽条件（标题为空 / 标题==页面标题）照搬到这里当并组门槛，
               实测会闯祸：**点过下载**后，下载自身的 ranged 请求会在池里留下"无标题 + 无时长"的条目，
               它们命中「标题为空」→ 把**两个不同视频的行**串成一组（旧标题 + 档位并集 45→76），
               用户看到的是"新视频读取不到"。证据：不点下载时同场景是 2 行 ✅，点过下载就变 1 行 ❌。
               放宽条件只在 keyOf 里成立（那里有单条媒体的页面语义）；这里必须**两侧标题有交集**才算同一条通路。
               仍能修 B 站那类「同视频两条通路」（面板在 annotateVariants 之前已用当前页 tabTitle 给空标题兜底，
               两条通路的标题都等于页面标题 → 交集成立；跨视频的无标题碎片不再能并）。 */
            const _ok = [..._sLess].some((x) => _sOther.has(x));
            if (_ok) {
              const _lk = dA ? ks[j] : ks[i];
              if (_lessJoined.has(_lk)) {
                /* BRIDGE_GUARD：这组无时长碎片已经归属过一个视频了 —— 再并就成"桥" */
                try { if (globalThis.__cfPipe2) globalThis.__cfPipe2.bridgeSkip = (globalThis.__cfPipe2.bridgeSkip || 0) + 1; } catch (e) {}
              } else { _lessJoined.add(_lk); union(ks[i], ks[j]); }
            }
            continue;
          }
          if (Math.abs(dA - dB) > 1.5) continue;
          /* 标题相同（或至少一方没有真标题）→ 同一视频的另一条通路 */
          /* ★ MERGE_TITLE_GUARD ②（同一天的同一个 bug，字面位置在 union）：
             原来 anyUntitled = "任一条目缺真标题" —— 组里条目一多几乎恒真 → 只要时长相近就把
             **两个不同视频**并成一行（TikTok 实测 out=12 / rows 5→4）。改成按**显示标题**判交集：
             两侧都有标题且无交集 → 不并；同一视频的两条通路（标题都等于页面标题）交集成立 → 照旧并 ✓；
             两侧都完全没有标题 → 仍视为同一条通路（与 durlss 分支同口径，本地测试页依赖）。 */
          const _sA = _titleSet(A);
          const _sB = _titleSet(B);
          const bothUntitled = !_sA.size && !_sB.size;
          const sameTitle = [..._sA].some((t) => _sB.has(t));
          if (sameTitle || bothUntitled) union(ks[i], ks[j]);
        }
      }
      const un = new Map();
      for (const [k, arr] of groups) { const r = find(k); if (!un.has(r)) un.set(r, []); un.get(r).push(...arr); }
      groups.clear();
      for (const [k, v] of un) groups.set(k, v);
    } catch (e) {}
    try {
      if (globalThis.__cfPipe2) {
        globalThis.__cfPipe2.groups = groups.size;
        globalThis.__cfPipe2.n = list.length;
        globalThis.__cfPipe2.key0 = String(keyOf(list[0]));
        globalThis.__cfPipe2.t0 = typeof list[0].type + ':' + String(list[0].type);
        globalThis.__cfPipe2.k1 = String(keyOf(list[1] || {}));
        globalThis.__cfPipe2.keys = [...groups.keys()].map((x) => String(x).slice(0, 40));
        globalThis.__cfPipe2.sizes = [...groups.values()].map((a) => a.length);
        globalThis.__cfPipe2.seed = [..._seedDur.entries()].map((e) => String(e[0]).slice(0, 26) + '=' + e[1]);
      }
    } catch (e) {}
    /* MERGE_ONE_ROW：同一视频的多条通路**合并成一行**，档位取并集去重。
       上一次合并失败（代码里旧注释记录了）的原因是「只并档位、没并来源」：
       do_download 转发的是**基准 media** 的 _raw，选到别的通路的档位时，
       SW 记下的 media_hash 与行 hash 对不上 → 进度恒 0。
       这次把来源也带上（__src*），并让 args.media_hash 以**行 hash** 为权威。 */
    const _bestH = (m) => (m.playlist || []).reduce((a, p) => Math.max(a, (p && p.h) || 0), 0);
    for (const arr of groups.values()) {
      if (arr.length < 2) continue;
      arr.sort((a, b) => (Number(b.duration) || 0) - (Number(a.duration) || 0));
      // 基准：档位最多者优先；同档位数取分辨率高的（并集最大）
      const base = arr.reduce((a, b) => {
        if (state.caps && state.caps.group && state.caps.group.sourceIdentityFirst
            && _hasRealTitle(a) !== _hasRealTitle(b)) return _hasRealTitle(b) ? b : a;
        const na = (a.playlist || []).length, nb = (b.playlist || []).length;
        if (nb !== na) return nb > na ? b : a;
        return _bestH(b) > _bestH(a) ? b : a;
      });
      const seen = new Set();
      const merged = [];
      for (const mm of arr) {
        for (const p of (mm.playlist || [])) {
          if (!p) continue;
          /* 去重键：格式+高度+体积+URL 尾段（不能用完整 URL —— 同档在不同通路下签名不同） */
          const k = String(p.demuxer || "") + "|" + String(p.h || 0) + "|"
            + String(p.contentLength || 0) + "|" + String(p.video || "").slice(-40);
          if (seen.has(k)) continue;
          seen.add(k);
          merged.push(mm === base ? p : Object.assign({}, p, {
            __srcRaw: mm._raw || null,
            __srcMetaRaw: mm._metaRaw || null,
            __srcHeaders: mm.headers || null,
            __srcMaster: mm.masterUrl || "",
            __srcKind: mm.type || "",
          }));
        }
      }
      merged.sort((a, b) => ((b.h || 0) - (a.h || 0)) || ((b.contentLength || 0) - (a.contentLength || 0)));
      base.playlist = merged;
      base.qualityCount = merged.length;
      base.bestHeight = merged.reduce((a, p) => Math.max(a, (p && p.h) || 0), 0) || null;
      base.mergedSources = arr.length;
      for (const mm of arr) { if (mm === base) continue; mm.__mergedAway = true; }
    }
    // 同一组的成员在最终列表里是连续的，把组内按 variantIndex 排一下，
    // 保证「显示顺序 = 序号」。不排的话：variantIndex 是在分组阶段按时长分配的，
    // 而最终 list 的顺序由别的因素决定，实测出现过
    // 「第一行 Stream 2/2、第二行 Direct 1/2」—— 序号倒着，用户看着别扭。
    // ★ 连续性用 **title** 判断：分组用的 key 是 `title|thumbnail`（不是 hash ——
    //   用 hash 判断会一个都排不了，因为同一视频的两条通路 hash 不同）。
    //   只调整**组内**次序，不动整体顺序。
    for (let i = 0; i < list.length;) {
      if (!list[i].variantGroup) { i++; continue; }
      const t0 = S(list[i].title);
      let j = i + 1;
      while (j < list.length && S(list[j].title) === t0) j++;
      const seg = list.slice(i, j);
      seg.sort((a, b) => (a.variantIndex || 0) - (b.variantIndex || 0));
      for (let k = 0; k < seg.length; k++) list[i + k] = seg[k];
      i = j;
    }
    /* MERGE_ONE_ROW：被合并掉的通路从列表移除，一个视频只留一行 */
    list = list.filter((m) => !m.__mergedAway);
    return list;
  }

  /* ---------------- 数据：扩展内部下载状态（阶段①） ----------------
     扩展的下载分两阶段：
       ① 抓分片 + libav 合并  → 状态在 storage.session 的 downloading（Map<downloadId, state>）
       ② 调 chrome.downloads.download(blob) → 才进 chrome.downloads
     阶段①期间 chrome.downloads 里**什么都没有**，只读它会让用户以为点了没反应。
     state 字段（源码 Gy 内 download_progress 分支赋值）：
       status: queuing | downloading | finalizing | …
       percent / fetched_bytes_count / output_duration_s（仅 downloading 时存在） */
  async function readDownloading() {
    let st;
    try { st = await chrome.storage.session.get('global_session_state'); } catch { return []; }
    const v = st?.global_session_state?.__serde_val || {};
    const dl = unpack(v.downloading);
    const out = [];
    if (dl instanceof Map) {
      for (const [id, raw] of dl) {
        const s = raw || {};
        const media = s.media || {};
        const args = s.download_args || {};
        out.push({
          id: String(id),
          status: S(s.status),
          percent: typeof s.percent === 'number' ? s.percent : null,
          fetched: Number(s.fetched_bytes_count) || 0,
          outputDur: Number(s.output_duration_s) || 0,
          title: S(media.title) || S(args.good_basename) || 'Download',
          hash: S(media.hash),
          bitrate: Number(s.bitrate) || Number(args.extension && 0) || 0,
          entry: args.quality || null,
        /* TOTAL_IN_ARGS：把 SW 任务里的真实体积带出来给 totalBytesOf */
        total_bytes: Number(s.total_bytes) || 0,
        });
      }
    }
    /* PCT_PEAK_HOLD：当前还活着的任务集合 —— 不在里面的峰值要清掉，
       否则同一个 id 被复用时会一直卡在旧峰值（比如永远 100%）。 */
    try {
      const alive = new Set(out.map((x) => x.id));
      for (const k of [...pctPeak.keys()]) if (!alive.has(k)) pctPeak.delete(k);
    } catch (e) {}
    return out;
  }

  /* ---------------- 默认档位 ----------------
     不能默认选最高：实测 4K 源 17 档，最高档 27987k（≈28 Mbps）× 634 s ≈ 2.2 GB，
     用户点一下就是一个 2GB 任务。
     策略：有分辨率 → 取最接近 1080p；
           无分辨率（YouTube 只给码率）→ 取中间档；
           档位 ≤2 → 直接取最高（此时体积可控，没必要刻意降画质）。 */
  function defaultQualityIndex(playlist) {
    if (!playlist || !playlist.length) return 0;
    if (playlist.length <= 2) return 0;
    let best = -1, bestDiff = Infinity;
    playlist.forEach((p, i) => {
      const h = Number(p.h);
      if (!h) return;
      const d = Math.abs(h - 1080);
      if (d < bestDiff) { bestDiff = d; best = i; }
    });
    if (best >= 0) return best;
    return Math.floor((playlist.length - 1) / 2);
  }

  /* ---------------- 阶段①条目去重 ----------------
     扩展在下载完成后不一定立刻把条目从 downloading 移除（实测残留 >15s），
     而 chrome.downloads 里已经有对应文件了 → 队列区会同时出现
     「进行中的 video」和「已完成的 video (8).mp4」，即幽灵任务。
     做法：拿 chrome.downloads 的文件名（去掉扩展名）与 active 标题比对；
     浏览器给重名文件加 " (N)" 后缀，所以同时接受 `t` 与 `t (` 前缀。
     局限：若先后下载两个【同标题】的不同视频，新任务可能被误判为已完成。
     这种重复下载已被扩展自身的 transient_history 检查挡掉，实际很难触发。 */
  function pruneActive(act, dls) {
    if (!act.length || !dls.length) return act;
    const names = dls.map((d) => S(d.name).replace(/\.[^.]+$/, '').toLowerCase());
    return act.filter((a) => {
      const t = S(a.title).toLowerCase();
      if (!t) return true;
      return !names.some((n) => n === t || n.startsWith(t + ' ('));
    });
  }

  /* ---------------- 数据：下载任务（阶段②） ----------------
     必须按 byExtensionId 过滤：
       chrome.downloads.search({}) 返回的是**整个 profile 的所有下载记录**，
       包含用户手动下载的文件、其他扩展下载的文件。
       不过滤的话队列区会变成「浏览器下载历史」——
       实测混进过 inst.exe、用户自己下的视频等，用户会看到一堆与扩展无关的条目。
     DownloadItem.byExtensionId 是本扩展 ID 才算自己的（实测 null = 用户/网页发起）。 */
  /* MIN_DONE_BY_HASH：读 SW 的 state.downloaded —— 这份带 media_hash，
     能和媒体行精确关联。chrome.downloads 那份没有 media_hash，
     只能靠文件名猜标题，而落盘名往往是 UUID，猜不中（实测）。 */
  async function readCompleted() {
    const out = [];
    try {
      const raw = await chrome.storage.session.get('global_session_state');
      const v = raw && raw.global_session_state && raw.global_session_state.__serde_val;
      if (!v) return out;
      const dl = unpack(v.downloaded);
      if (dl instanceof Map) {
        for (const [, rec] of dl) {
          const r = rec || {};
          const full = S(r.path) || "";
          if (!full) continue;
          out.push({
            id: String(r.downloaded_id || r.browser_download_id || ""),
            name: full.replace(/\.[^.]+$/, ""),
            fullName: full,
            /* UNIT_MB_CONSISTENT：got/total 一律 MB —— fmtMB() 的入参约定就是 MB。
               这里原来塞的是原始字节，而 readDownloads 那条是除过 1048576 的，
               两路单位不一致 → 历史行 fmtMB(it.got) 又除一次 → 0.56MB 显示成 572.81 GB（实测）。 */
            got: (Number(r.bytes) || 0) / 1048576,
            total: (Number(r.bytes) || 0) / 1048576,
            state: 'complete',
            ts: Number(r.download_timestamp) || 0,
            media_hash: S(r.media_hash) || "",
          });
        }
      }
    } catch (e) { /* 绝不因它把整页打空 */ }
    return out;
  }

  async function readDownloads() {
    try {
      const list = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 60 });
      const mineId = chrome.runtime.id;
      return list
        .filter((d) => d.byExtensionId === mineId)
        .slice(0, 10)                       // 队列区最多留最近 10 条
        .map((d) => ({
          id: d.id,
          name: (d.filename || '').split(/[\\/]/).pop() || 'download',
          state: d.state,                   // in_progress | complete | interrupted
          /* UNIT_MB_CONSISTENT：got/total 一律 MB（与 readCompleted 同约定） */
          got: (d.bytesReceived || 0) / 1048576,     // MB
          total: (d.totalBytes || 0) / 1048576,
          paused: d.paused,
          error: d.error || null,
        }));
    } catch { return []; }
  }
  function sampleSpeed(it, now) {
    const k = 'dl' + it.id;
    let s = spd.get(k);
    if (!s) { s = { lastGot: it.got, lastT: now, mbps: 0 }; spd.set(k, s); return 0; }
    const dt = (now - s.lastT) / 1000;
    if (dt < 0.4) return s.mbps;
    const inst = dt > 0 ? (it.got - s.lastGot) / dt : 0;
    s.mbps = s.mbps ? s.mbps * 0.6 + inst * 0.4 : inst;
    if (s.mbps < 0) s.mbps = 0;
    s.lastGot = it.got; s.lastT = now;
    return s.mbps;
  }

  /* ---------------- 下载（真实契约） ----------------
     条目不再合并（与原版一致：同一视频的两条通路各自独立），
     所以 media 始终就是它自己，不需要再按 _from 切换。 */
  /* ---------------- 镜像探活 ----------------
     ★ [5t10] 为什么需要：B站 的 PCDN 会**按请求轮换主机**，实测同一条 dash 轨
       · xy***.mcdn.bilivideo.cn:8082      → HTTP 206 ✔
       · b-***.edge.mountaintoys.cn:4483   → HTTP 403 ✘
     轮换结果不可预测，写死跳过表没用（TikTok 的 v16 可以写死，B站 不行）。
     做法：站点规则把 baseUrl + backupUrl 全带出来（item.alts），开下前用一次
     Range 请求探活，挑第一条能用的。只在有备用时探（cands>1），
     避免给所有站点平白加一次往返。全部不通时回退主 URL，
     让 worker 报真实错误，而不是在这里吞掉。 */
  async function pickLiveUrl(primary, alts) {
    const cands = [primary].concat(Array.isArray(alts) ? alts : []).filter(Boolean);
    if (cands.length < 2) return primary;
    for (const u of cands) {
      let to = 0;
      try {
        /* ★ [cf-q3] 探测必须带超时。
           原来是无超时的 fetch —— 候选 CDN 只要「连得上但不回包」
           （PCDN 常见），这里就会一直挂着，startDownload 永远不返回，
           表现就是「点了下载毫无反应」：按钮停在 Starting…、
           没有进度、chrome.downloads 里也没有条目。
           3 秒拿不到就换下一个；全部失败则回退主 URL（宁可试一次也别卡死）。 */
        const ctl = new AbortController();
        to = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, 3000);
        const r = await fetch(u, { method: 'GET', headers: { Range: 'bytes=0-1' }, signal: ctl.signal });
        clearTimeout(to); to = 0;
        try { if (r.body && r.body.cancel) await r.body.cancel(); } catch (e) {}   // 别把 Range body 留着
        if (r.ok || r.status === 206) return u;
      } catch { /* 超时或失败，换下一个 */ }
      finally { if (to) clearTimeout(to); }
    }
    return primary;
  }

  /* ---------------- strategy 选择 ----------------
     ★ 2026-10 实测定位（重要）：
     原实现把 strategy 写死成 `audioOnly ? 'm3u8_audio_only' : 'm3u8_audio_video_one_source'`，
     对**普通直链 MP4/WebM** 也派 m3u8 策略 → worker 把 mp4 当 HLS manifest 解析 →
     报 "Video Media Manifest does not contain video URLs" → 面板永久停在 Preparing… 0%。
     实测样本：https://www.w3schools.com/html/mov_bbb.mp4
       cf_strategy: {strategy:"m3u8_audio_video_one_source", url:".../mov_bbb.mp4", willUseJs:true}
       download_error: "Video Media Manifest does not contain video URLs"

     现在按媒体实际形态分流。worker 认的策略全集见 download_worker 的 Mo() 分派：
       m3u8_* / youtube_* / http_* / mpd_*  各 4 个变体（audio_only /
       audio_video_one_source / audio_video_two_sources / video_preview）。

     变体选择依据：
       · audioOnly（entry.video 为空或与 audio 相同）      → *_audio_only
       · 两条独立源（entry.audio 存在且 != entry.video）  → *_audio_video_two_sources
       · 其余（音视频合一）                              → *_audio_video_one_source

     ★ 关于 jsfetch 后缀：http_* 只有部分带 _jsfetch。实测本机 jsfetch 工作正常
       （worker 日志确认 will_use_jsfetch=true 时走 jsfetch 路径），故直链优先用
       带 _jsfetch 的变体；`http_audio_video_two_sources` 无 jsfetch 版本，
       two_sources 场景回退到不带后缀的那个。 */
  function pickStrategy(m, entry, audioOnly) {
    const twoSources = !audioOnly && !!entry.audio && entry.audio !== entry.video;
    // 与 startDownload 用同一套归一化：entry.video 可能是 CDN 条目对象而非字符串
    // （实测 Vimeo）。判型只看扩展名，拿不到就按直链处理。
    const urlStr = (v) => {
      if (typeof v === 'string') return /^https?:\/\//i.test(v) ? v : '';
      if (v && typeof v === 'object') {
        for (const k of ['url', 'avc_url', 'mp4', 'avc', 'baseUrl', 'base_url', 'src', 'href']) {
          const x = v[k];
          if (typeof x === 'string' && /^https?:\/\//i.test(x)) return x;
        }
      }
      return '';
    };
    const url = urlStr(audioOnly ? entry.audio : (entry.video || entry.audio || m.masterUrl));
    const t = String(m.type || '');

    // 1) YouTube
    if (m.isYoutube || t === 'youtube_format') {
      /* ★ [5t16] 结论修正（2026-10 实测）：
         · 走 youtube_* 但**两条轨都缺 content_length** 时，worker 的 Ei() 两条轨
           都走 Ce()（单连接 JS 逐块读），实测仅 ~12 KB/s。
         · 单独照抄 http_*_jsfetch（ffmpeg 路径）能到 ~830 KB/s，但那是
           **单连接**水平（实测单连接上限 ~1.3MB/s，而并行可达 4~16MB/s），
           且 ffmpeg jsfetch 不读 cf_yt_par，所以调 8路/16路毫无变化。
         · 正解：补齐 video/audio 两边的 content_length（见上方 audioSize 采集），
           让 Ei() 的 lt() 并行 Range 分片两条轨都生效 —— 这才是唯一能吃到
           cf_yt_par 并发、突破单连接上限的路径。
         之前把 YouTube 改到 http_*_jsfetch 只是绕开了 Ce() 的慢，
         但把并发能力一起绕掉了，故这里改回 youtube_*。 */
      return 'youtube_' + (audioOnly ? 'audio_only'
        : twoSources ? 'audio_video_two_sources' : 'audio_video_one_source');
    }
    // 2) DASH / MPD
    if (t === 'mpd_playlist' || t === 'mpd' || /\.mpd(\?|$)/i.test(url)) {
      return 'mpd_' + (audioOnly ? 'audio_only' : 'audio_video_one_source');
    }
    // 3) HLS：**必须以 URL 为准**。
    //    ★ 关键实测（2026-10）：扩展把普通 MP4 直链也标成 `type === "http_playlist"`
    //      （样本 https://www.w3schools.com/html/mov_bbb.mp4 的 type 就是 http_playlist）。
    //      所以只看 type 会把 mp4 误判成 HLS → 派 m3u8 策略 → worker 报
    //      "Video Media Manifest does not contain video URLs"。
    //      正确做法：http_playlist 必须再用**扩展名**二次判别（.m3u8 才是真 HLS）。
    const looksHls = /\.m3u8(\?|#|$)/i.test(url);
    const looksDash = /\.mpd(\?|#|$)/i.test(url);
    const isHls = t === 'm3u8' || looksHls;
    if (t === 'http_playlist' && !looksHls && !looksDash) {
      // http_playlist 但不是 m3u8 → 普通直链，落到下面的直链分支
    } else if (isHls) {
      return 'm3u8_' + (audioOnly ? 'audio_only'
        : twoSources ? 'audio_video_two_sources' : 'audio_video_one_source');
    }
    // 4) 普通直链（mp4/webm/…）：这里就是原先误派 m3u8 的分支
    if (audioOnly) return 'http_audio_video_one_source_jsfetch';
    if (twoSources) return 'http_audio_video_two_sources_jsfetch';
    return 'http_audio_video_one_source_jsfetch';
  }

  async function startDownload(m, entry, strategyOverride, quotaTicket) {
    /* ★ SITE_SCOPE_GUARD：跨站残留条目（siteHost 与当前页面不同站）一律不派发 ——
       否则会带着**本站的 Referer/Origin** 去下别站的流（实测泄漏场景点下载：403 或下到错内容）。
       正常情况下列表已被 filterSiteMedia 过滤掉这些行，这里是第二道闸（防手滑/竞态）。 */
    try {
      const sh = String((m && m.siteHost) || '').trim();
      const ph = _hostOf(state.followUrl || '');
      if (sh && ph && !_sameSite(sh, ph)) {
        toast('This item belongs to ' + sh + ' — open that page to download it');
        return;
      }
    } catch (e) {}
    if (window.CFDesktop) {
      const desktopResult = await window.CFDesktop.tryStart(m, entry, state.caps);
      if (desktopResult) return desktopResult;
    }
    const dlId = 'download_' + (crypto.randomUUID ? crypto.randomUUID()
      : String(Date.now()) + Math.random().toString(16).slice(2));
    const P = (v) => ({ __serde_tag: 'primitive', __serde_val: v });
    const U = (v) => ({ __serde_tag: 'url', __serde_val: v });
    /* ★ ENTRY_DBG：派发时 entry 到底是哪一档、分母算出来多少。
       实测反推：进度分母约 81.7MB（11.4MB→14%、68.6MB→84%），
       而选中的 2160p 显示 8.73GB —— 差两个数量级，像是拿音轨当了分母。
       这里把 entry 的关键字段与 combinedSizeMB 的结果一起记下来。
       （注意：必须写在函数体的**语句位置**；上次插进对象字面量中间导致面板整页空白。） */
    try {
      globalThis.__cfEntryDbg = {
        at: Date.now(),
        entryKeys: entry ? Object.keys(entry).slice(0, 20) : [],
        contentLength: Number(entry && entry.contentLength) || 0,
        audioSize: Number(entry && entry.audioSize) || 0,
        bw: Number(entry && entry.bw) || 0,
        h: Number(entry && entry.h) || 0,
        hasVideo: !!(entry && entry.video),
        hasAudio: !!(entry && entry.audio),
        videoIsAudio: !!(entry && entry.video && entry.video === entry.audio),
        mDuration: Number(m && m.duration) || 0,
        combinedMB: +Number(combinedSizeMB(entry, m) || 0).toFixed(1),
        playlistLen: (m && m.playlist && m.playlist.length) || 0,
        qi: (m && m.hash && state.qiFor) ? state.qiFor[m.hash] : null,
        qiEntryMB: (() => { try { const idx = state.qiFor[m.hash];
          const q = m.playlist[Number.isFinite(idx) ? idx : 0];
          return q ? +Number(combinedSizeMB(q, m) || 0).toFixed(1) : null; } catch (e) { return null; } })(),
        firstEntryMB: (() => { try { return m.playlist[0] ? +Number(combinedSizeMB(m.playlist[0], m) || 0).toFixed(1) : null; } catch (e) { return null; } })(),
      };
    } catch (e) {}

    const audioOnly = (!entry.video || entry.video === entry.audio) && !!entry.audio;
    // two_sources 判定与 pickStrategy 内保持一致：
    // 音视频分成两条独立 URL（DASH 分轨，如 B 站）时为 true。
    const twoSources = !audioOnly && !!entry.audio && entry.audio !== entry.video;

    // ★ 2026-10 修：派发前把 URL **归一化成 http(s) 字符串**。
    //   实测 Vimeo（player.vimeo.com/video/76979871）：entry.video 有时是
    //   **CDN 条目对象** {avc_url, captions, fallback_url, origin, url}，
    //   而非字符串。原实现直接 `U(url)` 包成 {__serde_tag:'url', __serde_val:<对象>}，
    //   SW 侧 Te() 执行 `new URL(对象)` 抛 TypeError →
    //   面板卡 Downloading 0%、worker 零诊断、chrome.downloads 为空。
    //   这里按「优先取 url，再依次尝试常见直链字段」归一化，
    //   全部拿不到就明确报错，不再把脏数据发给 SW。
    const asUrl = (v) => {
      if (typeof v === 'string') return /^https?:\/\//i.test(v) ? v : '';
      if (v && typeof v === 'object') {
        for (const k of ['url', 'avc_url', 'mp4', 'avc', 'baseUrl', 'base_url', 'src', 'href']) {
          const x = v[k];
          if (typeof x === 'string' && /^https?:\/\//i.test(x)) return x;
        }
      }
      return '';
    };
    let url = asUrl(audioOnly ? entry.audio : (entry.video || entry.audio || m.masterUrl));
    if (!url) {
      throw new Error('该条目没有可用直链（URL 解析为空）');
    }
    // 镜像探活：B站 这类 PCDN 轮换主机，直接发可能撞上 403 的那台
    url = await pickLiveUrl(url, entry.alts);
    let audioLive = '';
    if (twoSources) {
      audioLive = asUrl(entry.audio);
      if (audioLive) audioLive = await pickLiveUrl(audioLive, entry.audioAlts);
    }
    const ext = entry.demuxer === 'webm' ? 'mkv' : (audioOnly ? 'mp3' : 'mp4');

    // headers 规范化：[["k","v"],...]
    // sent_headers 解包后已是该形状；若混入对象形式则转一次，避免 SW 侧解析异常
    /* MERGE_ONE_ROW：跨通路的档位用它**自己那条通路**的请求头，
       否则 Referer/Origin 不匹配会被 CDN 403。 */
    const _hdrSrc = (entry && entry.__srcHeaders) || m.headers;
    const headers = Array.isArray(m.headers)
      ? m.headers.map((h) => Array.isArray(h) ? [S(h[0]), S(h[1])]
          : (h && typeof h === 'object' ? [S(h.name ?? h[0]), S(h.value ?? h[1])] : null))
          .filter((h) => h && h[0])
      : [];

    // 存一份「文件名 → 封面」映射。
    // 为什么必须持久化：chrome.downloads 的条目只有文件名，没有封面；
    //   而历史区会列出**跨页面**的下载（B 站下的、Bob Seger 下的…），
    //   只靠本页 state.media 回查的话，别的页面下的记录永远匹配不上，
    //   历史行就只能显示渐变占位块（看起来像图片加载失败）。
    //   开下时顺手存一份，之后无论翻到哪个页面都能配上封面。
    if (m.thumbnail) {
      try {
        const fname = S(state.names[m.hash]).trim() || m.title || 'video';
        const raw = await chrome.storage.local.get('cf_thumbs');
        const map = (raw && raw.cf_thumbs) || {};
        map[fname.trim().toLowerCase()] = m.thumbnail;
        // 只留最近 60 条，避免无限增长
        const keys = Object.keys(map);
        if (keys.length > 60) for (const k of keys.slice(0, keys.length - 60)) delete map[k];
        await chrome.storage.local.set({ cf_thumbs: map });
      } catch { /* 存封面失败不影响下载 */ }
    }

    const args = {
      download_id: P(dlId),
      headers: { __serde_tag: 'headers', __serde_val: headers },
      // 用户在 UI 里改过名字就用他的，否则用网页标题
      good_basename: P(S(state.names[m.hash]).trim() || m.title || 'video'),
      subdir: P(''),
      muxer: P(entry.demuxer === 'webm' ? 'mkv' : 'mp4'),
      duration: P(Number(m.duration) || 0),
      save_as: P(false),
      // ★ 2026-10 修：`*_jsfetch` 策略必须带 will_use_jsfetch=true。
      //   原实现恒为 false，导致 SW 的 tu() 走最后那个 else 分支：
      //     } else { t = await vt([e.url.href], e.headers); }
      //   该分支**只取 url、完全丢弃 url_audio**，于是 B 站这种 dash 分轨站点
      //   （http_audio_video_two_sources_jsfetch）只建立了视频轨的 fetch 规则，
      //   音频轨取不到 → 面板永久停在 Preparing… 0%、chrome.downloads 为空、
      //   worker 连一条诊断都不回报（因为任务根本没起到 worker 的 Mo()）。
      //   对比 SW 源码里 tu() 的正确分支：
      //     else if (e.will_use_jsfetch) {
      //       n.push(e.url.href);
      //       e.strategy == "http_audio_video_two_sources_jsfetch" && n.push(e.url_audio.href);
      //       t = await Gs(n, e.headers);
      //     }
      //   只有 will_use_jsfetch=true 才会把 url_audio 一起交给 jsfetch。
      //   注：m3u8_* 策略由 SW 在 lp() 分支里自行强制置 true，这里不重复干预；
      //   本改动只对 `http_*_jsfetch` 生效，不影响其它策略。
      /* TOTAL_IN_ARGS：把这一档的真实体积（视频 + 音轨）随命令一起下发。
         进度条分母靠它 —— 之前靠面板事后反查 media 拿体积，遇到
         「站点规则注入、任务 hash=site:vimeo」或「媒体已离开列表」就拿不到，
         分母变 0，进度条永远停在 0%（用户截图就是这个现象）。 */
      /* TOTAL_VIA_COMBINED：总大小走 combinedSizeMB —— 和行里显示的体积是同一套逻辑，
         已经处理了音轨计入、以及各种拿不到真实长度时的兜底（码率×时长等）。
         原来直接取 entry.contentLength + entry.audioSize，
         而站点规则注入的媒体（如 vimeo）这俩都是 0 → 分母 0 → 进度条永远 0%。 */
      total_bytes: P(Math.round(combinedSizeMB(entry, m) * 1048576)),
      will_use_jsfetch: P(/_jsfetch$/.test(String(strategyOverride || pickStrategy(m, entry, audioOnly)))),
      strategy: P(strategyOverride || pickStrategy(m, entry, audioOnly)),
      url: U(url),
      carry_get_params: P(false),
      extension: P(ext),
      is_youtube: P(!!m.isYoutube),
      throttle: P(!!m.isYoutube),
      cache: P(m.cache || 'default'),
      /* ★ [5t13] content_length 必须下发 —— 它决定走并行分片还是单连接顺序读。
         worker 侧（以 youtube_audio_video_two_sources → Ei() 为例）：
           t.content_length.isSome() ? await lt(...)   // 并行 Range 分片，吃满带宽
                                     : await Ce(...)   // 单连接整条流顺序读，且每块都上报进度
         实测同一 googlevideo URL：
           SW 内直接 fetch(Range 2MB) → 206 / 2.2s / 930 KB/s（几乎跑满代理 1140 KB/s）
           但 worker 下载           → ~12 KB/s（慢 80 倍）
         差别就是 Ce() 走了单连接顺序读。原实现从不发 content_length
         （SW 自己的构造器 cp() 是会带的，我们手写 args 漏了），
         于是所有带分片能力的通路全退化成 Ce()。
         注：拿不到真实长度时仍发 none —— Ce() 能正常下载，只是慢。 */
      content_length: (Number(entry.contentLength) > 0)
        ? { __serde_tag: 'some', __serde_val: P(Number(entry.contentLength)) }
        : { __serde_tag: 'none' },
      // ↓ 这两个是 serde Option::None。初版漏掉后 SW 读 .__serde_tag 直接抛
      //   "Cannot read properties of undefined (reading '__serde_tag')"，
      //   下载静默失败；真实消息共 17 个字段，不是 15 个。
      subtitles: { __serde_tag: 'none' },
      audio_language: { __serde_tag: 'none' },
      // ★ 2026-10 补：`url_audio` 是 **two_sources 策略的必需品**。
      //   worker 侧 Or()（http_audio_video_two_sources_jsfetch）会执行
      //     ffmpeg -i jsfetch:<url> -i jsfetch:<url_audio> -map 0:v:0 -map 1:a:0?
      //   而 m3u8/youtube 的 two_sources 变体同样取 t.url_audio。
      //   原实现从不发这个字段 → B 站这类 DASH 分轨站点（entry.audio !== entry.video）
      //   派了 two_sources 但 url_audio=undefined → worker 构造 ffmpeg 参数时挂起，
      //   既不报错也不回执，面板永久停在 Preparing… 0%、chrome.downloads 为空。
      //   实测样本：bilibili BV1GJ411x7h7（URL 后缀 _da2-1- = dash 音频轨）。
      //   非 two_sources 场景发 Option::None，语义与官方一致。
      url_audio: (twoSources && audioLive) ? U(audioLive) : { __serde_tag: 'none' },
      // 与 url_audio 配套：worker 的音频下载分支会读它
      //   （isSome() 时走分片并发 lt()，否则退化为顺序下载 Ce()）。
      //   ★ 绝不能发 NaN：entry.audioSize 经常不存在，Number(undefined)=NaN，
      //     而 worker 的 lt() 用 A=content_length 做循环上界——
      //     `for(;!(u>=A);)` 在 A=NaN 时条件恒真 → **worker 死循环**，
      //     既不报错也不回执，面板永久停在 Preparing… 0%、downloading map 为空。
      //     实测：B 站 BV1GJ411x7h7（http_audio_video_two_sources_jsfetch）。
      //   只有拿到有效正数才发 some，其余一律 none。
      audio_content_length: (twoSources && Number.isFinite(Number(entry.audioSize)) && Number(entry.audioSize) > 0)
        ? { __serde_tag: 'some', __serde_val: P(Number(entry.audioSize)) }
        : { __serde_tag: 'none' },
    };
    // 记下这份 args —— 暂停/继续要用**同一个 download_id** 重发，
    // worker 的断点记录正是按 download_id 索引的，换 id 就等于从头下。
    /* MERGE_ONE_ROW：把**行 hash** 作为权威值随 args 下发。
       合并后同一行可能发出来自不同通路的档位（各自 _raw 里的 hash 不同），
       只有统一成行 hash，面板 stateFor() 才能匹配上任务、进度才出得来。 */
    args.media_hash = String(m.hash || "");
    args.quota_ticket = String(quotaTicket || '');
    state.dlArgs[dlId] = args;

    // do_download 的 data 需要三个字段（源码 Gy() 逐个 Te() 解包）：
    //   download_args / media / meta  —— 少任何一个都会在 SW 侧
    //   抛 "Cannot read properties of undefined (reading '__serde_tag')" 并静默失败。
    // media 与 meta 直接转发 storage 里的原始 serde 对象，最不易出错。
    // ★ 2026-10 修：media / meta 缺失会让 SW 的 Gy() 第一行就抛错。
    //   SW 侧原码：
    //     let n=Te(e.data.download_args), r=Te(e.data.media), o=Te(e.data.meta);
    //   Te() 第一件事就是读 `.__serde_tag`，任一为 undefined 即抛
    //   "Cannot read properties of undefined (reading '__serde_tag')"。
    //   而 Ar() 分支是 `Gy(a, await t, o)` —— **没有 await**，
    //   这个异常变成 unhandled rejection 被静默吞掉，
    //   表现为：面板停在 Preparing… 0%、downloading map 为空、worker 零诊断。
    //
    //   为什么某些站点会缺：`_raw` / `_metaRaw` 只在「从 storage 解包媒体」那条
    //   路径上赋值（见上方 mWrap/metaRaw）；而 clipforge-site-rules.js 从页面
    //   JSON 直接注入的媒体（B 站/抖音/TikTok/Vimeo）没有这两个字段。
    //   实测：bilibili BV1GJ411x7h7 → SW 轨迹停在
    //     2:UNPACK_FAIL Cannot read properties of undefined (reading '__serde_tag')
    //     2a:dataKeys=download_args   ← 只剩这一个键
    //
    //   兜底：SW 侧 Gy() 实际只用到 media 的 hash / type / is_youtube / has_drm，
    //   meta 只用到 tab_id / url / favicon_url。补最小可用 serde 结构即可。
    const fallbackMedia = () => ({
      __serde_tag: 'object',
      __serde_val: {
        hash: P(String(m.hash || 'media_hash_0')),
        type: P(String(m.type || 'http_playlist')),
        is_youtube: P(!!m.isYoutube),
        has_drm: P(false),
        initiator: { __serde_tag: 'none' },
        thumbnail_url: { __serde_tag: 'none' },
        title: P(S(m.title || 'video')),
        duration: P(Number(m.duration) || 0),
      },
    });
    const fallbackMeta = () => ({
      __serde_tag: 'object',
      __serde_val: {
        tab_id: P(Number(m.tabId) || 0),
        url: { __serde_tag: 'none' },
        favicon_url: { __serde_tag: 'none' },
      },
    });

    return chrome.runtime.sendMessage({
      msg: {
        name: 'do_download',
        data: {
          download_args: { __serde_tag: 'object', __serde_val: args },
          /* ★ MEDIA_HASH_ALIGN（2026-10-13，修 TikTok 下载后无 Saved）：
             原来 media 直接透传原始嗅探条（m._raw / entry.__srcRaw）——它的 hash 与
             download_args.media_hash（= m.hash，行 hash）**不是同一个值** ✗
             实测 TikTok：hashResolve media=media_hash_1470139977536 / args=media_hash_3243475152958 ✗；
             抖音对照：三者一致（site:douyin:<id>）→ Saved 正常 ✓。
             修法：把 media 的 hash 对齐成行 hash（只改 hash 字段，其它保持原样）→ 与 args 一致。 */
          media: (() => {
            const _raw = (entry && entry.__srcRaw) || m._raw || fallbackMedia();
            try {
              const _tag = _raw && _raw.__serde_tag;
              const _val = _raw && _raw.__serde_val;
              if (_tag === "object" && _val && typeof _val === "object") {
                const _old = _val.hash && _val.hash.__serde_val;
                const _new = String(m.hash || "");
                if (_new && String(_old || "") !== _new) {
                  _val.hash = { __serde_tag: "primitive", __serde_val: _new };
                  try { globalThis.__cfHashAlign = { at: Date.now(), old: String(_old || ""), neo: _new }; } catch (e) {}
                }
              }
            } catch (e) {}
            return _raw;
          })(),
          meta: (entry && entry.__srcMetaRaw) || m._metaRaw || fallbackMeta(),
        },
      },
      channel: 1,
    }).catch((e) => {
      // 兜底也失败时把真实错误抛出来，别再静默
      try { console.error('[ClipForge] do_download 派发失败:', e); } catch {}
      throw e;
    }).then((_res) => {
      const _resolvedId = String((_res && _res.download_id) || '');
      if (_resolvedId && _resolvedId !== String(dlId)) state.dlArgs[_resolvedId] = args;
      return _res;
    });
  }

  /* ---------------- toast ---------------- */
  /* ---------------- 滚动区高度吸附 ----------------
     问题：max-height 写死 px（如 174px）是按「估计行高」算的，
     而实际行高随字号、内容、系统字体缩放变化 → 滚动区会**切在半行上**
     （实测 YouTube 8 档时第 6 档只露出上半截）。
     做法：渲染后量出真实行高，把 max-height 吸附成「整数行 + 间隙 + 内边距」。 */
  function snapScrollHeights() {
    const fit = (sel, rowSel, maxRows) => {
      const box = document.querySelector(sel);
      if (!box) return;
      const rows = [...box.querySelectorAll(rowSel)];
      box.style.maxHeight = '';
      if (rows.length <= maxRows) return;            // 装得下就不滚
      const rowH = rows[0].getBoundingClientRect().height;
      if (!rowH) return;
      const gap = parseFloat(getComputedStyle(box).rowGap) || 0;
      const padB = parseFloat(getComputedStyle(box).paddingBottom) || 0;
      const h = maxRows * rowH + (maxRows - 1) * gap + padB;
      box.style.maxHeight = Math.round(h) + 'px';
    };
    /* ★ SIDEBAR_FILL（用户：「不要滚动条，除非视频溢出」「视频拉通到底部」）：
       侧栏模式下 .mlist 已经是 flex:1 1 auto（CSS 注释原文：吃掉剩余高度），
       这里再写死 4 行 maxHeight 会把它**按死在 4 行高** —— 明明下面还有一大片空间，
       也会卡出滚动条（用户截图即此：5 条视频、滚动条 + 下方整片留白）。
       所以侧栏模式**一律不设上限**，交给 flex：只有内容真超过可用高度才滚动。
       弹窗模式高度有限（480px），保留行数吸附，避免滚动区切在半行上。 */
    const _sidebarMode = document.documentElement.getAttribute('dockmode') === 'sidebar';
    const _clearCap = (sel) => { const b = document.querySelector(sel); if (b) b.style.maxHeight = ''; };
    if (_sidebarMode) { _clearCap('.mlist'); _clearCap('.histlist'); }
    else {
      fit('.mlist', '.mrow', 4);    // 视频列表：最多 4 整行，超出内部滚动
      if (state.showHistory) fit('.histlist', '.histrow', 6);
    }
  }

  let toastTimer;
  function toast(msg, ms) {
    let t = document.getElementById('cf-toast');
    if (!t) { t = el('div'); t.id = 'cf-toast'; t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite'); document.body.append(t); }
    t.textContent = msg; t.classList.add('on');
    clearTimeout(toastTimer);
    /* 默认 2.2s；字幕等"结果性"提示传更长（用户反馈：一闪而过 = 看起来没反应）。 */
    toastTimer = setTimeout(() => t.classList.remove('on'), Number(ms) > 0 ? Number(ms) : 2200);
  }

  /* ---------------- 缩略图 ---------------- */
  /* ★ PAGE_THUMB_FALLBACK（2026-10-11，用户：「所有的平台都有缩略图了么」）：
     行没有封面时用**页面 og:image** 兜底。实测 douyin/vimeo 的嗅探行 thumbnail_url 为空
     → 面板行恒无封面（bilibili/tiktok/youtube 走站点规则行，本来就有）。
     约束照 §8.2 的 CF_PAGE_META：① 只在**主框架**取值（iframe 广告会抢答）；
     ② **只在单视频页**取值（页面 video 恰好 1 个）—— 否则列表页每行都会挂同一张页面级封面，误导。
     为什么不用 CF_PAGE_META 消息：那条只对声明了 pageMeta 的站（youtube）生效；
     这里是通用兜底 → 直读 meta（面板 tick 不是嗅探热路径，§8.1 禁令只针对嗅探回调）。 */
  /* ★ COVER_PROBE（2026-10-12）：**数据驱动**的封面探针。
     背景：抖音 modal 页**完全没有 og 标签**（实测 22s 内 og:* 一个都没有）→ og 兜底对它无效；
     封面只在接口数据里（hook 已把 aweme 累积到 window.__cfDYIndex，含 video.cover.url_list）。
     配置全来自规则：global / idRe / path（'|' 多候选）—— 引擎侧不含站点名，可远程改。 */
  const PAGE_THUMB_FN = (cp) => {
    try {
      if (window.top !== window) return '';
      /* 有些站点（如新版 Vimeo）把 VideoObject 放在 JSON-LD，而非 window 全局。
         规则给出 jsonLdPath / jsonLdType，仍由通用探针按数据选择，避免站点分支。 */
      if (cp && cp.jsonLdPath) {
        const readPath = (node, path) => {
          let cur = node;
          for (const key of String(path || '').split('.')) {
            if (cur == null) return undefined;
            cur = Array.isArray(cur) ? cur[Number(key)] : cur[key];
          }
          return cur;
        };
        const wantedType = String(cp.jsonLdType || '').toLowerCase();
        const findValue = (node, depth) => {
          if (!node || typeof node !== 'object' || depth > 12) return '';
          if (!wantedType || (Array.isArray(node['@type']) ? node['@type'] : [node['@type']])
            .some((t) => String(t || '').toLowerCase() === wantedType)) {
            const value = readPath(node, cp.jsonLdPath);
            const candidates = Array.isArray(value) ? value : [value];
            const url = candidates.find((v) => typeof v === 'string' && /^https?:\/\//i.test(v));
            if (url) return url;
          }
          for (const key of Object.keys(node)) {
            const found = findValue(node[key], depth + 1);
            if (found) return found;
          }
          return '';
        };
        for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
          try { const found = findValue(JSON.parse(script.textContent || ''), 0); if (found) return found; } catch (e) {}
        }
      }
      if (cp && cp.global) {
        const idx = window[cp.global];
        if (!idx) return '';
        let id = '';
        try { const m2 = new RegExp(cp.idRe || '(\\d{6,})').exec(location.href); id = m2 ? m2[1] : ''; } catch (e) {}
        let node = id ? idx[id] : null;
        /* 退化：URL 取不到 id 时用索引里第一条带 video 的（仍是"当前页那个视频"的近似） */
        if (!node) { for (const k of Object.keys(idx)) { if (idx[k] && idx[k].video) { node = idx[k]; break; } } }
        if (!node) return '';
        for (const p of String(cp.path || '').split('|')) {
          let cur = node;
          for (const k of p.split('.')) { if (cur == null) break; cur = Array.isArray(cur) ? cur[Number(k)] : cur[k]; }
          /* ★ 必须支持**数组**（2026-10-12 实测踩到）：抖音的封面在 `origin_cover.url_list`
             里，那是个**字符串数组**；原来只认 string → 永远取不到（索引里 58 条、当前视频也在，
             但封面恒为 null）。取数组里第一个非空字符串。 */
          if (Array.isArray(cur)) { const s = cur.find((x) => typeof x === 'string' && x); if (s) return s; }
          /* ★ 也要支持**对象**（2026-10-12）：vimeo 的封面是 playerConfig.video.thumbs
             = { '640': url, '1280': url, ... } —— 从对象的值里取第一个非空字符串。 */
          if (cur && typeof cur === 'object') {
            for (const k of Object.keys(cur)) { const v = cur[k]; if (typeof v === 'string' && v) return v; }
          }
          if (typeof cur === 'string' && cur) return cur;
        }
        return '';
      }
      /* A media player poster is a stronger page-cover signal than a large unrelated image. */
      const posterNode = document.querySelector('video[poster], [poster]');
      const poster = posterNode && String(posterNode.getAttribute('poster') || '').trim();
      if (poster) { try { const u = new URL(poster, location.href); if (/^https?:$/.test(u.protocol)) return u.href; } catch (e) {} }
      const m = document.querySelector('meta[property="og:image"], meta[name="og:image"]');
      const u = m && m.content ? String(m.content) : '';
      /* ★ PAGE_THUMB_LARGEST_IMG（2026-10-12）：og:image 缺失**或本身就是 logo** 时，
         退一步取页面上**最大的可见图片**（实测 Twitch/Imgur 的 og:image 都是自家 logo，
         被排除后封面恒空；而页面上就有 640×360 的直播预览图 / 435×652 的帖子图）。
         安全边界：只在"同一视频页面"采用（makeThumb 侧仅单条视频门控），
         且只取 naturalWidth≥200 & naturalHeight≥150 里**面积最大**的那张。 */
      const biggestImg = () => {
        try {
          let best = '', bestArea = 0;
          for (const im of document.querySelectorAll('img[src]')) {
            /* ★ LAZY_IMG（2026-10-12 实测）：懒加载图片还没解码时 naturalWidth/Height = 0，
               会被尺寸门槛直接过滤（Twitch 频道页 58 张图 → 候选 0 ✗）。
               退回**渲染盒尺寸**（懒加载图也有布局盒），这样未解码的真图也能被选中。 */
            let w = im.naturalWidth || 0, h = im.naturalHeight || 0;
            if (!w || !h) {
              try { const b = im.getBoundingClientRect(); w = Math.round(b.width) || w; h = Math.round(b.height) || h; } catch (e) {}
            }
            if (w < 200 || h < 150) continue;
            const src = String(im.currentSrc || im.src || '');
            if (!/^https?:/i.test(src)) continue;
            if (/favicon|logo|sprite|placeholder|apple-touch/i.test(src)) continue;
            const hint = (String(im.alt || '') + ' ' + String(im.className || '') + ' ' + String(im.getAttribute('data-testid') || ''));
            if (/avatar|icon|emoji|badge|sticker|profile/i.test(hint)) continue;
            const area = w * h;
            if (area > bestArea) { bestArea = area; best = src; }
          }
          return best;
        } catch (e) { return ''; }
      };
      if (!u) return biggestImg();
      /* ★ 排除 logo / favicon / 占位图（2026-10-12 实测）：reddit 帖子页的 og:image 是
         `redditstatic.com/shreddit/assets/favicon/192x192.png` —— **网站 logo 而非视频封面**。
         挂上去比没有更糟（用户会以为那是封面）→ 明确排除。
         （原来还有"可见 video 恰好 1 个"的门控，已去掉：抖音 modal 常是 2 个可见 video，
           会把抖音挡掉；而"是否同视频页面"的门控在 makeThumb 侧按行数判断，够用。） */
      /* ★ 是 logo 时**不再直接放弃**，而是退到页面上最大的可见图（见上） */
      if (/favicon|logo|sprite|placeholder|apple-touch/i.test(u)) return biggestImg();
      return u;
    } catch (e) { return ''; }
  };
  function refreshPageThumb() {
    const tabId = state.curTabId;
    if (!tabId) return;
    const now = Date.now();
    /* 页面能力和 JSON-LD 可能晚于媒体行到达；切换标签后从有限重试重新开始。 */
    if (state.pageThumbFor !== tabId) {
      state.pageThumb = ''; state.pageThumbFor = tabId;
      if (state.pageThumbRetryTimer) { clearTimeout(state.pageThumbRetryTimer); state.pageThumbRetryTimer = 0; }
      state.pageThumbTries = 0;
      state.pageThumbTab = null; state.pageThumbAt = 0;
    }
    if (state.pageThumbTab === tabId && now - (state.pageThumbAt || 0) < 4000) return;
    if (state.pageThumbBusy || (state.pageThumbTries || 0) >= 5) return;
    state.pageThumbTries = (state.pageThumbTries || 0) + 1;
    state.pageThumbBusy = true; state.pageThumbTab = tabId; state.pageThumbAt = now;
    const retryLater = () => {
      if (state.curRowCount !== 1 || state.pageThumbRetryTimer || (state.pageThumbTries || 0) >= 5) return;
      state.pageThumbRetryTimer = setTimeout(() => {
        state.pageThumbRetryTimer = 0;
        if (state.curTabId !== tabId || state.pageThumbFor !== tabId || state.pageThumb || state.pageThumbBusy) return;
        state.pageThumbTab = null; state.pageThumbAt = 0;
        refreshPageThumb();
      }, 1500);
    };
    try {
      const _cp = (state.caps && state.caps.coverProbe) || null;
      /* MAIN world 可见 Vimeo 的 JSON-LD 和注入器维护的页面全局。 */
      chrome.scripting.executeScript({ target: { tabId: tabId }, func: PAGE_THUMB_FN, args: [_cp], world: 'MAIN' })
        .then((r) => {
          const _nv = (r && r[0] && r[0].result) || '';
          const _changed = _nv !== (state.pageThumb || '');
          const _active = state.curTabId === tabId;
          if (_active) { state.pageThumb = _nv; state.pageThumbFor = tabId; }
          state.pageThumbBusy = false;
          if (_active && !_nv) retryLater();
          if (_changed) { try { tick(); } catch (e) {} }
        })
        .catch(() => {
          const _active = state.curTabId === tabId;
          if (_active) { state.pageThumb = ''; retryLater(); }
          state.pageThumbBusy = false;
        });
    } catch (e) {
      state.pageThumbBusy = false;
      if (state.curTabId === tabId) retryLater();
    }
  }
  function makeThumb(m, i, kind) {
    const d = el('div', 'thumb t' + ((i % 4) + 1));
    /* ★ YT 封面回退（详情页 SPA 刷新后无封面）：媒体没带 thumbnail 时，
       用当前页视频 id 的确定性地址（state.subs.thumb，由 probeYtSubs 维护） */
    /* 页面封面只给单条视频兜底；多视频列表必须使用各行自己的封面。
       行数少不代表属于同一视频，历史视频不能借用当前页封面。 */
    refreshPageThumb();
    const _pageThumb = (state.pageThumbFor && state.pageThumbFor === state.curTabId
      && state.curRowCount === 1) ? (state.pageThumb || '') : '';
    /* ★ 永久诊断字段（同 __cfDataPanel 风格）：封面兜底链路每一环的值。
       面板的 state 是模块作用域、外部读不到 → 必须由引擎自己暴露（本轮排查踩到）。 */
    try {
      globalThis.__cfThumbDbg = {
        curTabId: state.curTabId ?? null, pageThumbTab: state.pageThumbTab ?? null,
        thumb: state.pageThumb ? String(state.pageThumb).slice(0, 64) : null,
        rowCount: state.curRowCount ?? null, hasCoverProbe: !!(state.caps && state.caps.coverProbe),
        usedPageThumb: !!_pageThumb, mediaThumb: !!(m && m.thumbnail), at: Date.now(),
      };
    } catch (e) {}
    const _mediaThumb = String((m && m.thumbnail) || '');
    const _usableMediaThumb = _mediaThumb && !/favicon|logo|sprite|placeholder|apple-touch/i.test(_mediaThumb)
      ? _mediaThumb : '';
    const _src = _usableMediaThumb || (state.curRowCount === 1 && m && m.isYoutube && state.subs && state.subs.thumb) || _pageThumb || '';
    if (_src) {
      const img = el('img');
      img.src = _src; img.alt = ''; img.loading = 'lazy';
      img.onerror = () => img.remove();
      d.append(img);
    }
    if (kind) d.append(el('span', 'k', kind));
    if (m && m.hasDrm) d.append(el('span', 'drm', 'DRM'));
    return d;
  }
  const kindOf = (m) => m.type.includes('mpd') || m.type.includes('dash') ? 'MPD'
    : m.playlist.length && !m.playlist[0].video ? 'AUDIO' : 'HLS';

  /* ---------------- 面向人的文案 ----------------
     原则：不把后端术语直接摆给用户看。
       · 清晰度一律给分辨率（1080p / 720p），只有拿不到分辨率时才退回码率
       · 媒体类型 m3u8_playlist / dash_manifest / youtube_format → 统一叫 Stream
       · 阶段①状态 queuing / finalizing → Queued / Finishing up            */
  const QUALITY_RANK = [[4320, '8K'], [2160, '4K'], [1440, '2K'], [1080, 'Full HD'],
                        [720, 'HD'], [480, 'SD'], [360, 'SD'], [240, 'Low'], [144, 'Low']];
  /** 容器/封装格式（给人看的） */
  function formatOf(p) {
    const d = S(p.demuxer).toLowerCase();
    if (d === 'webm') return 'WebM';
    if (d === 'mkv') return 'MKV';
    if (d === 'mp3' || d === 'm4a' || d === 'aac') return 'MP3';
    if (d === 'mp4' || d === 'm4a_video') return 'MP4';
    return d ? d.toUpperCase() : 'MP4';
  }
  /** 从档位标签里解析竖屏有效高度（分辨率）——站点规则给的标签格式五花八门：
   *    1080p / 1080P / 852x480 / 1080×1920(竖屏取短边) / 4K / 2160p / 1080P60
   *  旧实现只认小写 `1080p`，B 站的「480P · 852x480 · 0.79Mbps」解析不到 →
   *  UI 只能显示 "Default"（实测 6 站里 B 站/抖音/Vimeo 全中）。 */
  function heightFromLabel(label) {
    const s = String(label || '');
    if (!s) return null;
    if (/\b8K\b/i.test(s)) return 4320;
    if (/\b4K\b/i.test(s)) return 2160;
    // 宽×高 → 竖屏取短边（1080x1920 的「清晰度」是 1080）
    let m = s.match(/(\d{3,4})\s*[x×]\s*(\d{3,4})/i);
    if (m) return Math.min(+m[1], +m[2]);
    // 1080p / 1080P / 1080P60
    m = s.match(/\b(\d{3,4})\s*[pP](\d{2})?\b/);
    if (m) return +m[1];
    return null;
  }

  /** 从档位标签里解析码率（bps），拿不到返回 0（标签里常见 0.79Mbps / 3866k） */
  function bitrateFromLabel(label) {
    const s = String(label || '');
    let m = s.match(/([\d.]+)\s*mbit/i);
    if (m) return Math.round(parseFloat(m[1]) * 1e6);
    m = s.match(/([\d.]+)\s*k(?:bps)?\b/i);
    if (m) return Math.round(parseFloat(m[1]) * 1000);
    return 0;
  }

  /** 清晰度主标签：优先分辨率 */
  function qualityLabel(p) {    /* AUDIO_ONLY_LABEL：纯音频轨明确标注，不再伪装成「Original」。
       旧的表现：YouTube 的音轨因为没有分辨率，掉进下面的兜底分支显示 "Original"，
       用户看着像一条普通视频（用户反馈「音频下载也在列表内」）。 */
    if (p.audioOnly) {
      if (p.bw) return 'Audio ' + Math.round(p.bw / 1000) + 'k';
      return 'Audio only';
    }
    if (p.h) return p.h + 'p';
    if (p.bw) {
      // 拿不到分辨率时，用码率给个通俗档位词，而不是甩 "3866k"
      const k = p.bw / 1000;
      if (k >= 6000) return 'High';
      if (k >= 2500) return 'Medium';
      if (k >= 1000) return 'Standard';
      return 'Low';
    }
    // The option already displays file size separately; size is not a quality label.
    return 'Original';
  }
  /** 清晰度副标签：分辨率档位名（Full HD / HD …），没有就不显示 */
  function qualitySub(p) {
    if (!p.h) return '';
    const hit = QUALITY_RANK.find(([h]) => p.h >= h);
    return hit ? hit[1] : '';
  }
  function estimatedAudioBytes(p, m) {
    const exact = Number(p && p.audioSize) || 0;
    if (exact > 0) return exact;
    const bw = Number(p && p.audioBw) || 0, dur = Number(m && m.duration) || 0;
    return p && p.audio && bw > 0 && dur > 0 ? (bw / 8) * dur : 0;
  }
  /** 大小：优先实测字节，否则用码率×时长估算 */
  function qualitySize(p, m) {
    if (p.contentLength > 0) return (Number(p.contentLength) + estimatedAudioBytes(p, m)) / 1048576;
    if (p.audioSize > 0 && !p.video) return p.audioSize / 1048576;
    const bw = (Number(p.bw) || 0) + (Number(p.audioBw) || 0), dur = Number(m?.duration) || 0;
    if (bw > 0 && dur > 0) return (bw / 8) * dur / 1048576;
    return (Number(p.estimatedSize) || 0) / 1048576;
  }
  /** ★ [cf-q4] 下拉里展示的体积：**视频轨 + 音轨合计**
      YouTube / B站 是 DASH 分轨，扩展会把两条轨合并后再存盘，
      但 qualitySize 只算视频轨 —— 实测 144p 标 0.92 MB 实际落地 4.26 MB（差 4.6 倍），
      选高清时也普遍偏小 5~15%，用户很容易以为下错了。
      优先用真实 contentLength 相加；拿不到才退回码率×时长估算。 */
  function combinedSizeMB(p, m) {
    const v = Number(p && p.contentLength) || 0;
    const audio = estimatedAudioBytes(p, m);
    if (v > 0) return (v + audio) / 1048576;
    if (Number(p && p.audioSize) > 0 && !p.video) return audio / 1048576;
    const bw = (Number(p && p.bw) || 0) + (Number(p && p.audioBw) || 0), dur = Number(m && m.duration) || 0;
    if (bw > 0 && dur > 0) return (bw / 8) * dur / 1048576;
    return (Number(p && p.estimatedSize) || 0) / 1048576;
  }
  /** 媒体类型 → 人话 */
  const typeLabel = (m) => {
    if (m.playlist.length && !m.playlist[0].video) return 'Audio';
    /* UNKNOWN_DURATION_IS_NULL：原来这里是 `duration === 0 → Live stream`，
       但代码里没有任何真正的直播标记，时长缺失被一律当成直播 ——
       实测抖音这类不上报时长的站点全被误标。直播的时长确实未知，
       但时长未知不等于直播，所以去掉这条推断。 */
    return 'Video';
  };

  /* ---------------- 渲染 ---------------- */
  function render() {
    const host = document.getElementById('cf-v3');
    if (!host) return;

    // 结构没变（只是下载进度在走）→ 不重建 DOM，只增量更新。
    // 重建会让进度条元素被销毁重造，transition 与不确定动画每次归零 → 闪屏。
    const sig = structureSig();
    if (host.dataset.cfSig === sig && host.firstElementChild) {
      updateDynamic();
      schedulePrune();       // 增量路径也得收拾副信息，见 schedulePrune 注释
      return;
    }
    host.dataset.cfSig = sig;
    host.textContent = '';

    /* --- 免费版受限提示（仅真的被拦时出现） ---
       显示条件 = 扩展把 advertize_premium.blocked 置为 true（真的拒绝了下载），
       且用户没有点过 ✕ 忽略。下载成功时绝不出现。 */
    const limited = !!(state.premium && state.premium.blocked) && !state.noticeDismissed;
    const notice = el('div', 'notice');
    notice.id = 'cf-notice'; notice.hidden = !limited;
    notice.setAttribute('role', 'status'); notice.setAttribute('aria-live', 'polite');
    notice.tabIndex = 0;
    notice.setAttribute('aria-label', 'Free plan limit reached — click to dismiss');
    notice.append(
      el('b', null, 'Free plan'),
      el('span', null, ' · You have reached the download limit'),
      Object.assign(el('span', null, '✕'),
        { style: 'margin-left:auto;flex:none;opacity:.75' }),
    );
    const dismiss = () => {
      state.noticeDismissed = true;
      notice.hidden = true;
    };
    notice.onclick = dismiss;
    notice.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); dismiss(); }
    };
    host.append(notice);

    /* --- 内容区：每个视频一行，下载状态就地显示 ---
       历史不再往这里堆：已完成的任务收进 ◷ 浮层，主列表只服务「这个视频下不下、下到哪了」。 */
    const dls = state.downloads;
    const act = state.active;

    // 把一个视频关联到它的下载任务。
    //   阶段① 有 media.hash，可精确匹配；
    //   阶段②（chrome.downloads）没有 hash，只能按文件名前缀匹配
    //   （浏览器给重名文件加 " (N)" 后缀，所以同时接受前缀形式）。
    /* ★ STATEFOR_UNIFIED：原来这里有一份独立 stateFor（遮蔽模块级那个，两处行为不一致：
       内部缺标题兜底与 media 字段，模块级缺"优先未被取消"）。现改为委托给唯一的 stateForUnified。 */
    const stateFor = (m) => stateForUnified(m, dls, act);

    const dhead = el('div', 'sect');
    const histN = dls.filter((d) => d.state !== 'in_progress').length;
    dhead.append(
      el('span', 'sect-t', state.showHistory ? 'Download history' : 'Videos on this page'),
      el('span', 'sect-c', state.showHistory
        ? `${histN} item${histN === 1 ? '' : 's'}`
        : `${state.media.length} found`),
    );

    if (state.showHistory) {
      /* ---- 历史视图（从 ◷ 进入，弹窗窄时用它替换主列表）---- */
      const back = el('button', 'mini', '←');
      back.setAttribute('aria-label', 'Back to videos');
      back.onclick = () => { state.showHistory = false; render(); };
      dhead.prepend(back);
      const box = el('div', 'qsec');
      box.append(dhead, buildHistoryList());
      host.append(box);
    } else {
      /* ---- 主列表：一个视频一行 ---- */
      const qb = quotaBar();
      if (qb) host.append(qb);
      const mlist = el('div', 'mlist');
      mlist.setAttribute('role', 'list');
      if (!state.media.length) {
        // 区分三种「空」：列表页收敛（tiktok feed 一大堆已收敛）> 空壳 > 真没视频。
        // 列表页这个必须排第一 —— 它是最需要解释的一种，用户才不会以为坏了。
        if (state.feedList) {
          /* ★ PLATFORM_EMPTY_HINT_IN_FEED（方案 B）：列表页说明优先的规则不变，
             但**平台策略给了更具体的话术时用它的**（TikTok 推荐页：只跟随当前播放那条 /
             匹配不到时点进详情页下载）。其它站点仍用原英文说明。 */
          mlist.append(emptyBlock('Open a video to see download options',
        state.siteHint || ('Feed and list pages play video through streaming (no direct file URL), '
        + 'so there is nothing to download from here. '
        + 'Click the video to open its own page, then the download options appear.')));
        } else if (state.drmNotice) {
          // ★ [5t17] 说清「下不了」的原因，比通用空态有用得多
          mlist.append(emptyBlock('This video is DRM-protected',
            'The site serves it with Apple FairPlay DRM (skd:// key delivery), '
            + 'which no browser extension can decrypt. Try another video on this site.'));
        /* SITE_HINT_SHOWN：站点规则明确给了失败原因时优先显示它 ——
           比「Found a video, but no file yet」这种泛泛的说法有用得多，
           用户能据此判断要不要登录 / 换页面。 */
        } else if (state.siteHint) {
          mlist.append(emptyBlock('This site\u2019s data could not be read', state.siteHint));
        } else if (state.allShells) {
          // 「嗅探到了但取不到可用清晰度」—— 说明原因比干巴巴一句 No videos 有用得多
          // （实测抖音未登录首页就是这个情形）
          mlist.append(emptyBlock('Found a video, but no file yet',
            'Play the video on the page, then open this panel again. '
            + 'Some sites only give out the download link after the video starts playing.'));
        } else if (state.pageMetaFresh && state.pageMeta) {
          /* ★ NAV_PLACEHOLDER：等待新媒体期间，用页面数据先显示"这是哪个视频、正在读取档位"。 */
          const pm = state.pageMeta;
          const box = el('div', 'empty');
          const ico = el('div', 'empty-ico');
          if (pm.thumb) {
            const img = el('img');
            img.src = pm.thumb; img.alt = ''; img.loading = 'lazy';
            img.style.cssText = 'width:100%;max-width:210px;border-radius:8px;display:block;margin:0 auto 8px';
            img.onerror = () => img.remove();
            ico.style.cssText = 'background:none;padding:0';
            ico.append(img);
          } else {
            ico.appendChild(icon('video'));
          }
          const _dur = Number(pm.duration) || 0;
          const _dtxt = _dur > 0 ? Math.floor(_dur / 60) + ':' + String(_dur % 60).padStart(2, '0') : '';
          /* 标题可能还没到（页面数据看播放器脸色）→ 先只显示封面 + Reading formats…，
             绝不因为等标题而让面板"看着没反应"。 */
          box.append(ico, el('div', 'empty-t', pm.title || 'New video'),
            el('div', 'empty-d', (_dtxt ? _dtxt + ' · ' : '') + 'Reading formats…'));
          mlist.append(box);
        } else {
          /* UI_FIX：原「Play a video on the page and it will show up here.」
             没说清「谁做什么、什么时候出现」，且与上一行的计数重复。
             改成明确指引 + 视频图标（不是下载托盘）。 */
          mlist.append(emptyBlock('No video on this page yet',
            'Open a video, start playback, then choose a quality and download. Options appear here automatically.', 'video'));
        }
      } else {
        /* ★ 展示层排序：把「当前页面正在播的那条」提到最前。
             问题（verify-spa-real.mjs 真实点击复现）：YouTube 页内换视频后，
             discovered 会累积**该标签页上的所有视频**（主视频、推荐预加载、点过的，
             SW 桶上限 30），面板只按 tabId 过滤，于是新旧混排
             （实测换完「旧×2 + 新×2」共 4 行），用户找不到当前那个。

             放在 render() 而非 tick()：**排序是纯展示关切**，
             这里只对**副本**排序，state.media 本身不动。 */
        let rows = state.media;
        const curUrl = String(state.__curUrl || '');
        if (curUrl && rows.length > 1) {
          const norm = (u) => {
            try {
              const x = new URL(String(u));
              x.hash = '';
              // list/index/start/pp/si 等与「是不是当前这条」无关，留着会对不上
              for (const k of [...x.searchParams.keys()]) {
                if (/^(t|list|index|start|feature|ab|pp|si)$/i.test(k)) x.searchParams.delete(k);
              }
              return x.toString().replace(/\/$/, '');
            } catch { return String(u || ''); }
          };
          const cur = norm(curUrl);
          const onCur = (m) => !!(m && m.initiator && norm(m.initiator) === cur);
          const sorted = rows.slice().sort((a, b) => (onCur(b) ? 1 : 0) - (onCur(a) ? 1 : 0));
          // 双保险：万一排序结果异常变空，宁可保持原序也不要空列表
          if (sorted.length === rows.length) rows = sorted;
        }
        /* ★ DONE_LAST（用户：「下载过的要保留在最底部」）：
           已完成（Saved）的行统一沉到列表末尾，组内保持原相对顺序（sort 稳定）。
           判据与 mediaRow 的 doneOk 完全一致：phase1 的 done/complete，或 phase2 的
           complete；用户点过 ✕ 取消的不算（那些行已被 dismissed 过滤）。
           与上面 onCur 同一约定：**只排副本**，state.media 本身不动。 */
        if (rows.length > 1) {
          const isDone = (m) => {
            const s = stateFor(m);
            if (!s) return false;
            if (s.id && state.cancelled.has(s.id)) return false;
            return (s.phase === 1 && /^(done|complete)$/i.test(s.status || ''))
              || (s.phase === 2 && s.state === 'complete');
          };
          /* ★ FEED_NEW_TOP（用户：「新滚动的也不在最顶端」）：
             列表页/详情页统一按「稳定优先级 + 发现时间倒序」排：
               rank 0 = 有真标题的媒体（真正的视频）→ 组内按发现时间**新的在前**
               rank 1 = 无真标题的（登录弹窗/预播碎片）→ 沉到中下，但不丢弃（丢弃会让计数抖动）
               rank 2 = 已下载（Saved）→ 仍在最底（DONE_LAST）
             ts 来自 SW 的 discovery_timestamp_ms：同一批发现的时间相同 → 稳定排序保持批内原序，
             后发现的批次自然排到更上面。 */
          const _hasT = (m) => !!String((m && m.__realTitle) || '').trim();
          const _ts = (m) => Number(m && m.ts) || 0;
          const _rank = (m) => (isDone(m) ? 2 : (_hasT(m) ? 0 : 1));
          const doneLast = rows.slice().sort((a, b) => (_rank(a) - _rank(b)) || (_ts(b) - _ts(a)));
          if (doneLast.length === rows.length) rows = doneLast;
        }
        /* ★ 记录本轮渲染行数：PAGE_THUMB_FALLBACK 的页面 og:image 只对"单视频页"有意义
           （1~2 行）；列表页（很多行）挂同一张页面级封面会误导 → 用它当判据。
           比"数页面里可见 <video> 个数"可靠 —— 实测抖音 modal 页有时 1 个可见、有时 3 个（预建播放器），
           按 video 个数会时好时坏。 */
        state.curRowCount = rows.length;
        rows.forEach((m, i) => {
          const _r = mediaRow(m, i, stateFor(m));
          mlist.append(_r);
          /* 字幕格式条：紧跟本行 → 视觉上就是"下一行"（用户要求） */
          if (_r.__cfSubBar) mlist.append(_r.__cfSubBar);
        });
      }
      const sec = el('div', 'dsec');
      sec.append(dhead, mlist);
      host.append(sec);

      /* 「完成」区已移除（2026-11-01，用户要求「取消已下载的显示，只保留底部按钮的入口」）。
         原来主列表下方还有一个「Completed N」区块，它和底部工具栏的时钟按钮
         打开的是**同一份列表**（两处都调 buildHistoryList）：同一份历史在一屏里
         出现两次，而且一条都没有时空态文案还占掉整块高度。
         现在历史只剩一条入口：工具栏 clock 按钮（带数量角标）→
         state.showHistory=true → 主列表切成「Download history」视图（带返回键）。
         过滤逻辑没丢：那条视图走 buildHistoryList()，内部仍按 mediaForName
         只显示本页视频，不会混入别的页面下的下载。 */
    }

    /* 底部固定条已取消：下载按钮移到每个视频行内（就近操作 + 就近反馈） */

    /* --- 工具栏 --- */
    const tb = el('div', 'toolbar');
    const mk = (ico, label, fn, on) => {
      /* UI_FIX：破坏性按钮（清空历史）原来与「设置」相邻、同色同权重，
         无分隔也无危险色 —— 误触即清空。按图标名打 danger 类，配色与分隔交给 CSS。 */
      const b = el('button', 'tb' + (on ? ' on' : '') + (ico === 'trash' ? ' danger' : ''));
      // ico 一律是 ICON_PATHS 的 key，必须渲染成 SVG。
      // （曾经写成 `typeof ico==='string' ? textContent : appendChild`，
      //   结果整排按钮显示的是 "dock dockR pencil …" 这些 key 本身。）
      b.appendChild(icon(ico));
      b.setAttribute('aria-label', label); b.title = label;
      if (on) b.setAttribute('aria-pressed', 'true');
      b.onclick = fn;
      return b;
    };
    /* ★ 2026-11 重做侧栏开关（实测 probe-dock.mjs 的结论）：
       ① 原版 SW 的 x_() 用 chrome.sidebarAction.toggle()，但**本浏览器里
          chrome.sidebarAction 整个 API 都不存在**（实测 hasSidebarAction:false），
          那条路是死的 —— 原版在这里同样失效，不是 fork 改坏的。
       ② chrome.sidePanel.close() **也不存在**（实测 methods 里没有 close）
          —— 这就是用户报的「关闭侧栏无效」。
       ③ 走 SW 中转（sendMessage → Qx）切模式也不行：sidePanel.open()
          需要**用户手势**，从 popup 页发消息过去时 userActivation 已是 false
          （实测），浏览器直接忽略 →「打开侧栏」点了没反应。
       正确做法：**在面板页直接调** sidePanel.open()（这里有用户手势）；
       关闭没有 close API，改用 setOptions({enabled:false}) 关掉侧栏能力。
       （声明必须放在 tb.append 之前 —— 写在实参里是 SyntaxError，踩过。） */
    const inSidebar = () => document.documentElement.getAttribute('dockmode') === 'sidebar';
    /* 状态权威只在 SW 那边（Ob() 会按 mode 重设 sidePanel enabled）。
       ★ 面板侧**不要**再自己 setOptions —— 实测这里先 await setOptions(false)、
         再发 redock，SW 的 Ob() 稍后又按 dockmode 设回去，
         结果点「Popup mode」enabled 仍是 true（trail 全 true，白等 6 秒）。
         这里只负责「打开侧栏」（必须在本页做，才有用户手势）+ 通知 SW 切模式。 */
    const dockTo = (mode) => {
      try { chrome.runtime.sendMessage({ msg: { name: 'redock', data: { mode } }, channel: 1 }); } catch {}
    };
    /* ★ 底栏竞品化重排（用户指令）：[⚙][状态条][🕐][📁][🗑][│][▮]
       copy/help 我方无对应功能 → 不做（「只做已有的功能」）。 */
    const statusStrip = el('div', 'tbs');
    /* ★ DIAG_STRIP（2026-10-07）：底部加自证后缀 —— 用户截图即可看出
       "为什么只有一条"：m=媒体桶条数、f=其中 feed 条数、p=持久化条数。 */
    statusStrip.textContent = (state.showHistory ? 'Download history'
      : (state.media.length ? state.media.length + ' found' : 'No video on this page yet'));
    tb.append(
      mk('sliders', 'Settings', () => {
        /* 面板框架重写：打开自研设置页（不再唤出上游 com-settings 覆盖层）。 */
        openSettingsPage();
      }),
      statusStrip,
      /* 🕐 历史入口（带数量角标，既有功能原样搬迁） */
      (() => {
        const b = mk('clock', 'Show download history', () => {
          state.showHistory = !state.showHistory;
          render();
        }, state.showHistory);
        const histN = state.downloads.filter((d) => d.state !== 'in_progress' && mediaForName(d.name)).length;
        if (histN > 0) b.append(el('span', 'badge-n', String(Math.min(99, histN))));
        return b;
      })(),
      mk('trash', 'Clear completed downloads', () => {
        CF_UX.clearCompleted().then((n) => {
          state.downloads = state.downloads.filter((d) => d.state !== 'complete');
          render(); toast(`Cleared ${n} completed`);
        }).catch(() => toast('Clear failed'));
      }),
      el('span', 'tbsep'),
      /* ▮ 停靠单键。两条分支都必须走 applyDockMode —— 实测根因：
         · Popup（收回）分支原来只 setOptions(false)（且走的是死消息 dockTo），
           **从不恢复 action.default_popup** → popup="" 永久空置 → 点图标什么都没有
           （用户实测「点侧边栏隐藏后，图标就点不动了」）；
         · Sidebar 分支原来先 open() 再 enable（未启用时 open 必抛错）→ 侧栏根本打不开。 */
      inSidebar()
        ? mk('dock', 'Popup mode', async () => {
            await applyDockMode('popup').catch(() => {});   /* 关侧栏 + **恢复弹窗**（图标恢复可用） */
            chrome.storage.local.set({ cf_dock_user_set: true }).catch(() => {});
            toast('Popup mode — the toolbar icon opens the popup again');
          }, true)
        : mk('dockR', 'Sidebar mode', async () => {
            await applyDockMode('sidebar').catch(() => {});  /* 先 enable + 置空弹窗 */
            chrome.storage.local.set({ cf_dock_user_set: true }).catch(() => {});
            let opened = false;
            try {
              const w = await chrome.windows.getCurrent();
              await chrome.sidePanel.open({ windowId: w.id });   /* 此时已启用，且有真实点击手势 */
              opened = true;
            } catch (e) { /* applyDockMode 已保证状态自洽 */ }
            toast(opened ? 'Sidebar opened (docked right)'
                         : 'Sidebar enabled — the toolbar icon opens it');
          }, false),
    );
    window.CFDesktop?.mount(tb, state.caps);
    host.append(tb);

    // 布局吸附：把滚动区高度对齐到整行（须在 DOM 挂载后调用）
    snapScrollHeights();
    schedulePrune();        // 必须在 layout 之后，见 schedulePrune 注释
  }

  /* ---------------- 阶段① 行：抓分片 / 合并 ----------------
     状态映射（源码里 status 的取值）：
       queuing     → 排队中（还没开始抓）
       downloading → 正在抓分片，percent / fetched_bytes_count 有值
       finalizing  → 正在用 libav 合并，无进度（不确定进度条）
     速度由 fetched_bytes_count 的时间差分算出（扩展自己也算，但没写进 storage）。 */
  const STATUS_TEXT = {
    queuing: 'Queued',
    downloading: 'Downloading',
    finalizing: 'Merging…',
    aborted: 'Cancelling…',
  };
  /* ---------------- 把一个视频关联到它的下载任务 ----------------
     阶段① 有 media.hash，可精确匹配；
     阶段②（chrome.downloads）没有 hash，只能按文件名前缀匹配
     （浏览器给重名文件加 " (N)" 后缀，所以同时接受前缀形式）。
     render 与增量更新都要用，故提到外面。 */
  /* ★ [cf-q2] 卡死看门狗
     背景：SW 的保存步骤失败时（实测 TED 因文件名含 Windows 非法字符 : ? |
     被 chrome.downloads.download 抛 Invalid filename），错误只写进 notifications，
     而 UI 的行状态由 download_progress 的 status 驱动 —— 会永远停在 finalizing，
     面板显示 "Finishing up · 100%" 且没有任何提示，用户看到的是永久转圈。
     做法：记录每个任务「状态/字节数最后一次变化的时刻」，超过阈值仍未变化且
     处于非终态，就判定为失败，转成 Failed 态并给出可读原因。
     阈值：finalizing/queuing 本就没有进度概念，给 60s；downloading 卡住给 120s。 */
  const STUCK_FIN_MS = 90000, STUCK_DL_MS = 150000;
  const stuckTrack = new Map();   // id → { sig, since }
  function stuckOf(a) {
    if (!a || !a.id) return 0;
    /* ★ 信号只用「字节数 + 百分比」，**不能带 status**：
       实测（verify-watchdog.mjs）失败时 status 在 downloading / finalizing 之间
       反复横跳，带上它每次 tick 都被判为「有变化」，since 不断重置，
       看门狗永远不会触发。字节与百分比才是真正冻结的量。 */
    const sig = Math.round((a.fetched || 0) / 4096) + "|" + (a.percent == null ? "" : a.percent);
    const now = Date.now();
    const rec = stuckTrack.get(a.id);
    if (!rec || rec.sig !== sig) { stuckTrack.set(a.id, { sig, since: now }); return 0; }
    const idle = now - rec.since;
    const limit = a.status === "downloading" ? STUCK_DL_MS : STUCK_FIN_MS;
    return idle > limit ? Math.round(idle / 1000) : 0;
  }
  /* DEDUP_HISTORY：把两个来源的完成记录合并去重。
     chrome.downloads 的条目没有 media_hash、名字常是 blob UUID；
     SW 的 state.downloaded 有 media_hash 与正确文件名，优先用它。 */
  function dedupeDownloads(comp, rawDls) {
    const used = new Set();
    const out = comp.map((c) => ({ ...c, __fromSw: true }));
    for (const d of rawDls) {
      if (d.state === 'in_progress') { out.push({ ...d, __fromSw: false }); continue; }
      /* 同体积 + 同完成态 → 判为同一次下载，丢弃这条重复的 */
      let dup = false;
      for (const c of comp) {
        if (used.has(c.id)) continue;
        if (Math.round(Number(c.got || 0)) === Math.round(Number(d.got || 0)) && c.state === d.state) {
          used.add(c.id); dup = true; break;
        }
      }
      if (!dup) out.push({ ...d, __fromSw: false });
    }
    return out;
  }

  /* ★ STATEFOR_UNIFIED（2026-10-13，阶段③）：本文件原来有两个 stateFor，行为不一致。
     现在只保留这一个（render() 内部那处已改为委托）。并入内部版的优点：phase1 优先挑"未被取消"的任务。
     证据：SW 诊断出现 saved（下载成功）但面板无完成态 → 双实现路径导致。 */
  function stateForUnified(m, dls, act) {
    // 按 media.hash 精确关联（与原版 panel.js 一致：s.has(w.media.hash)）
    /* STATEFOR_UNIFIED：优先挑"未被取消"的任务（原来只取第一条 —— 取消后 SW 侧僵尸任务会挡住重下） */
    const mine = act.filter((x) => x.hash && x.hash === m.hash);
    const a = mine.find((x) => !(x.id && state.cancelled.has(x.id))) || mine[0];
    if (a) return { phase: 1, ...a, media: m, stuck: (state.stuckNow && state.stuckNow.get(m.hash)) || 0 };
    /* ★ PREPARE_STATE：见 state.pending 定义处的完整说明。
       刚派发成功、chrome.downloads 还没登记 → 合成一个 phase1/queuing 状态，
       走既有的"下载中"渲染结构（Preparing… + 状态行 + ✕），不再假装空闲。
       退出条件：① 出现真实条目（同 id 或同 media_hash）→ 交回正常渲染；② 超过 TTL（默认 15 分钟）。
       两个条件都只做一次删除，不做任何等待。 */
    const _ph = String(m.hash || '');
    const _pend = state.pending && state.pending[_ph];
    if (_pend) {
      const _ttl = Number(_pend.ttl) || 15 * 60 * 1000;
      const _fresh = Date.now() - Number(_pend.at || 0) < _ttl;
      const _real = dls.some((x) => x && ((_pend.id && x.id === _pend.id) || (x.media_hash && x.media_hash === m.hash)));
      /* ★ PREPARE_FAIL：SW 报了这条 download_id 的 download_error（worker 在准备阶段就失败）
         → 立刻转成"失败"记账并退出合成态，别让这一行假装在准备。 */
      const _eRec = state.pendErr && state.pendErr[_pend.id];
      const _errAt = Number((_eRec && _eRec.at) || 0);
      if (_errAt && _errAt >= Number(_pend.at || 0)) {
        state.prepFail = state.prepFail || {};
        state.prepFail[_ph] = { at: Date.now(), id: _pend.id, msg: String((_eRec && _eRec.msg) || '').slice(0, 120) };
        try { delete state.pending[_ph]; } catch (e) {}
        try { toast('Download failed — tap ↻ to retry'); } catch (e) {}
      } else if (!_fresh || _real) { try { delete state.pending[_ph]; } catch (e) {} }
      else return { phase: 1, id: _pend.id, status: 'queuing', hash: m.hash, media: m, stuck: 0, preparing: true };
    }
    /* MIN_DONE_BY_HASH：按 media_hash 精确关联完成态。
       本文件里有**两个 stateFor**：render() 内部那个（mediaRow 走它）与模块级这个
       （updateDynamic 走它），两处都要有，否则重绘时完成态又丢了。
       chrome.downloads 的记录没有 media_hash，只能靠文件名猜标题，
       而落盘名往往是 UUID，猜不中；SW 的 state.downloaded 才带 media_hash。 */
    const byHash = dls.find((x) => x.media_hash && m.hash && x.media_hash === m.hash);
    if (byHash) return { phase: 2, ...byHash, media: m };
    /* HASH_ONLY_NO_TITLE_FALLBACK：媒体有 media_hash 时**只按 hash 关联**，
       不再退回按标题匹配。
       实测（test-multirow.mjs）：同一视频的两条媒体（Direct / Stream）标题完全相同，
       按标题匹配会让**两行都命中同一条完成记录**，于是两行一起显示「已下载」
       （用户反馈：第一个下完了，第二个还是显示已下载）。
       两行 hash 不同，只按 hash 关联就天然互不干扰。 */
    if (m.hash) {
      const byHash2 = dls.find((x) => x.media_hash && x.media_hash === m.hash);
      if (byHash2) return { phase: 2, ...byHash2, media: m };
      /* ★ PREPARE_FAIL：准备阶段失败过、且此后没有任何新状态 → 显示失败 + 重试（10 分钟窗口）。
         stuck:1 是既有渲染里"失败态"的判据（mediaRow 的 failed = … || st.stuck > 0），
         它同时让 busy 判为 false，于是不会又落回"下载中"外观。 */
      const _pf = state.prepFail && state.prepFail[String(m.hash)];
      if (_pf && Date.now() - Number(_pf.at || 0) < 10 * 60 * 1000) {
        return { phase: 1, id: String(_pf.id || ''), status: 'failed', hash: m.hash, media: m, stuck: 1, preparing: false, error: String(_pf.msg || '') || 'Download failed (preparing stage)' };
      }
      return null;
    }
    const base = S(m.title).toLowerCase();
    if (!base) return null;
    const d = dls.find((x) => {
      const n = S(x.name).replace(/\.[^.]+$/, '').toLowerCase();
      return n === base || n.startsWith(base + ' (');
    });
    return d ? { phase: 2, ...d, media: m } : null;
  }

  /** 预估总字节数（用于自己算百分比）
      downloading 条目里没有总量，只有已抓字节数。
      用「时长 × 该档码率」估：bytes = (bps/8) × 秒。
      找不到对应档位时退回媒体最高档（会偏大，百分比偏保守——宁可慢也不虚报）。 */
  function totalBytesOf(task) {
    /* ★ PROG_DEN_DBG：把「进度分母用了哪条来源、值多少」暴露到 window.__cfProgDbg，
       供测试探针读取。实测现象：面板知道 2160p = 8.73GB，但下载 248MB 就显示 83%
       → 分母约 300MB，错了两个数量级，进度条等于没意义。 */
    const _dbg = (src, val, extra) => {
      try {
        globalThis.__cfProgDbg = Object.assign({ src: src, val: Math.round(val || 0),
          mb: +(((val || 0) / 1048576).toFixed(1)), at: Date.now() }, extra || {});
      } catch (e) {}
      return val;
    };
    /* TOTAL_FROM_PANEL_MEDIA：总量要从**面板的媒体列表**里取，不能取 task.media。
       原来写的是 `const m = task.media`，但 readDownloading() 往外抛的对象里
       根本没有 media 字段（只有 hash/title/bitrate），于是：
         m → undefined → return 0 → progressOf 拿不到分母 → 百分比恒 0/null
       实测：速度在涨、体积在涨，进度条却一直 0%（用户截图就是这个现象）。
       面板自己持有完整 playlist（readMedia 里解析出的 contentLength/audioSize），
       按 hash 关联即可。 */
    const m = (state.media && task && task.hash)
      ? state.media.find((x) => x.hash === task.hash)
      : null;
    /* TOTAL_IN_ARGS：优先用下发时带的真实体积（视频+音轨），
       不依赖反查、也不受换页/关页影响。 */
    if (task && task.total_bytes > 0) return task.total_bytes;
    if (!m || !m.playlist || !m.playlist.length) return 0;
    // 该任务下的是哪一档：用 title 无法反推，保守取「用户选中的档」或最高档
    const idx = state.qiFor[m.hash];
    const p = (Number.isFinite(idx) && m.playlist[idx]) || m.playlist[0];
    /* ★ [cf-q4] 优先用真实字节数，且**必须把音轨算进去**。
       原来只有 bw*dur（视频轨码率×时长）：DASH 分轨站点分母偏小，
       fetched 很快追上分母 → 进度条提前冲到 100%，与实际不符
       （用户报「进度条和实际下载进度不符合」）。
       实测样本（YouTube Faded 1080p）：真实 = 视频 38.9MB + 音轨 3.3MB，
       而估算只覆盖视频轨。 */
    const vReal = Number(p && p.contentLength) || 0;
    if (vReal > 0) return vReal + (Number(p && p.audioSize) || 0);
    const bw = Number(p?.bw) || 0;
    const dur = Number(m.duration) || 0;
    if (bw > 0 && dur > 0) return (bw / 8) * dur;
    return _dbg('r2', 0, { expr: "0" });
  }

  /* FILL_FROM_LEFT：进度条从左往右涨（常规左对齐填充）。
     中间试过「从中间向两边」（left=(100-N)/2%），用户否掉了，改回左对齐。 */
  function setFillLeft(fill, pct) {
    const n = pct == null ? 0 : Math.max(0, Math.min(100, pct));
    fill.style.left = '0%';
    fill.style.width = n + '%';
  }

  /* BAR_TEXT_ALL：条内文字 = 速度 · 已下载 · 剩余 · 百分比 */
function fillBarText(node, st, pctIn, spdIn) {
    if (!node) return;
    const on = st && st.phase === 1 && st.status === 'downloading';
    /* QUEUING_IS_UNKNOWN：queuing 时给「Starting…」而不是清空 —— */
        /* 清空会只剩一个转圈的条，用户不知道在干什么。 */
        /* ★ PREPARE_LABEL（2026-10-13）：合并型下载在准备阶段（chrome.downloads 尚未登记）会一直停在 queuing，
           文案写「Starting…」用户会以为卡住/没反应（实测 405MB 的 2160p 要几十分钟）。
           区分出 st.preparing（面板侧 PREPARE_STATE 合成的状态）后如实说明在准备合并音视频。 */
        if (!on) { node.textContent = (st && st.phase === 1 && st.status === 'queuing') ? (st.preparing ? 'Preparing… (merging tracks)' : 'Starting…') : ''; return; }
    /* ★ PCT_COMPUTE_ONCE：调用方若已算好就复用，别再算一遍。
       progressOf/speedOf 每次行更新原来被算 2~3 遍（且 progressOf 带副作用写缓存）。 */
    const v = (spdIn === undefined) ? speedOf(st) : spdIn;
    const bits = [];
    if (v > 0) bits.push(fmtSpeed(v));
    if (st.fetched > 0) bits.push(fmtMB(st.fetched / 1048576));
    /* etaOf 没单独抽函数，直接在这里算（与原 buildStatText 同一套逻辑） */
    let eta = '';
    if (v > 0) {
      const p = (pctIn === undefined) ? progressOf(st) : pctIn;   /* PCT_COMPUTE_ONCE */
      if (p != null && p > 0 && p < 100 && st.fetched > 0) {
        /* ★ ETA_FROM_REAL_TOTAL：直接用真实总量，不再从百分比反推。
           原来 `totalMB = fetched / (p/100)`，而 p 有 Math.max(1,…) 下限 ——
           下载早期 p 恒为 1，总量被算成"已下的 100 倍"，剩余时间严重虚高
           （实测 113MB 时显示 9:32，按真实总量 8944MB 约 7:30）。 */
        const _realTotalMB = totalBytesOf(st) / 1048576;
        const totalMB = _realTotalMB > 0 ? _realTotalMB : (st.fetched / 1048576) / (p / 100);
        eta = fmtETA((totalMB - st.fetched / 1048576) / v, isNarrow());
      }
    }
    if (eta) bits.push(eta);
    node.textContent = bits.join(' · ');
  }

  /** SPEED_IN_BAR：把速度写进进度条内部的那个元素。
      只在「正在下载且有速度」时显示具体值，其余时刻给占位，避免闪烁。 */
  function fillSpeedInBar(node, st) {
    if (!node) return;
    const on = st && st.phase === 1 && st.status === 'downloading';
    const v = on ? speedOf(st) : 0;
    node.textContent = v > 0 ? fmtSpeed(v) : (on ? '…' : '');
  }

  /** 进度百分比
      阶段①：扩展的 percent 只在 downloading 期间写入，实测大视频常常拿不到
            （截图实测：状态是 Downloading、速度有、但 percent 恒为 null → 进度条永远 0%）。
            所以自己也算一份：已抓字节 / (时长×码率) 估总量。
              ① 有扩展给的 percent        → 用它
              ② 否则能估出总量            → 用字节比（这才是「下载了多少」的真相）
              ③ finalizing 且没有任何数据  → 100（分片已抓完，正在合并封装）
              ④ 其余                        → 0，静止不动，不动画 */
  /* ★ PCT_PEAK_HOLD：每个任务的进度峰值。
     用户报的确切现象（逐帧探针复现）：
       序列 0 → 1 → 32 → 57 → 96 → 【回弹】 → 1 → 2 → 3 …
     —— 音频那一段先冲到 96%，然后掉回 1% 重爬（视频那一段）。
     上游（worker → SW → 持久化 session state）在阶段切换时会把
     fetched_bytes_count 清一次；SW 侧已加「取最大」的夹子，但仍有一条路径会清零。
     进度回退在用户眼里就是坏了，所以**在显示层再兜一层**：
     同一个任务存活期间，显示的百分比只许前进。任务消失时清掉峰值。 */
  const pctPeak = new Map();
  let pctPeakSeen = new Set();
  
  /* ── 进度百分比 ──────────────────────────────────────────────────
     ★ PCT_BYTES_FIRST：**下载阶段以「已下字节 ÷ 总大小」为准**，
       worker 给的 percent 只在合并阶段（finalizing）用。

     为什么必须这样（用户报「83% 是不准的，实际不到 83」）：
       上一轮我给这条分支加"只许前进"夹子时，**误删了 `st.percent > 0` 这个守卫**，
       于是函数无条件从该分支返回 —— 下面按字节比算的那段成了死代码。
       结果下载阶段显示的是 worker 那套口径（来自合并轮询 100*outTime/duration），
       与"已下字节/总大小"完全不是一回事，百分比自然对不上。
       两个佐证：我为 totalBytesOf 和 mux 加的诊断**一次都没触发** ——
       正好说明字节比那条路径根本没被走到。

     总大小（分母）从哪来：面板派发时用 combinedSizeMB(entry, m) 算好、
       随命令下发的 total_bytes（实测 2160p = 8944.3 MB = 8.73GB ✔），
       SW 存进任务记录，readDownloading 带出来给 totalBytesOf。
       拿不到时才退回「码率×时长」估算。

     两条来源都夹「只许前进」（历史峰值），避免任何阶段切换导致屏幕回退。
     ──────────────────────────────────────────────────────────────── */
  function progressOf(st) {
    if (!st) return null;
    const _peakApply = (raw) => {
      const pk = pctPeak.get(st.id) || 0;
      const p = raw >= pk ? raw : pk;
      if (p > pk) pctPeak.set(st.id, p);
      return p;
    };
    if (st.phase === 1) {
      /* ① 下载阶段优先：字节比（分母 = 派发时算好的真实总体积） */
      const _total = st.fetched > 0 ? totalBytesOf(st) : 0;
      if (st.status !== 'finalizing' && st.fetched > 0 && _total > 0) {
        const p = _peakApply(Math.max(1, Math.min(100, Math.round((st.fetched / _total) * 100))));
        spd.set('pct:' + st.id, p);
        return p;
      }
      /* ② 合并阶段（或字节比拿不到）：用 worker 的 percent */
      if (typeof st.percent === 'number' && st.percent > 0) {
        let p = st.percent <= 1 ? st.percent * 100 : st.percent;
        p = Math.max(0, Math.min(100, Math.round(p)));
        p = _peakApply(p);
        spd.set('pct:' + st.id, p);
        return p;
      }
      const cached = spd.get('pct:' + st.id);
      if (typeof cached === 'number' && cached > 0) return cached;
      if (st.status === 'finalizing') return 100;   // 抓完了，正在合并
      /* 抓取中但一个字节都没报上来 → 不确定态（条纹动画），不是 0%。
         HLS/DASH 是"边下边喂 muxer"，worker 要等分片进 muxer 才报数；
         在此之前 percent 和 fetched 都是 0，渲染成 0% 看起来像卡死。 */
      if (st.status === 'downloading' || st.status === 'queuing') return null;
    }
    return st.total > 0 ? Math.min(100, Math.round(st.got / st.total * 100)) : null;
  }

  /** 阶段① 的瞬时速度（Δ已抓字节/Δt，指数平滑） */
  function speedOf(st) {
    if (!st || st.phase !== 1 || st.status !== 'downloading' || !(st.fetched > 0)) return 0;
    const k = 'act' + st.id, now = performance.now();
    let rec = spd.get(k);
    if (!rec) { rec = { lastBytes: st.fetched, lastT: now, mbps: 0 }; spd.set(k, rec); return 0; }
    const dt = (now - rec.lastT) / 1000;
    if (dt < 0.4) return rec.mbps;
    const inst = (st.fetched - rec.lastBytes) / 1048576 / dt;
    rec.mbps = rec.mbps ? rec.mbps * 0.6 + inst * 0.4 : inst;
    if (rec.mbps < 0) rec.mbps = 0;
    rec.lastBytes = st.fetched; rec.lastT = now;
    return rec.mbps;
  }

  /* ---------------- 增量更新（避免闪屏） ----------------
     原来每次 tick 都 host.textContent='' 重建整棵树：进度条被反复销毁重建，
     CSS transition 与不确定动画每次归零 → 闪屏（实测 25s 重建 15 次、
     而宽度改写 0 次，说明增量分支根本没走到）。
     签名只描述**结构形态**：
       idle      未下载（下拉框 + 下载按钮）
       busy      下载中（状态行 + 进度条 + 取消）
                 queuing / downloading / finalizing 三者结构完全一样、只是文字不同，
                 必须归并成一个值，否则下载全程每换一次状态就整树重建一次。
       in_progress / complete / interrupted（阶段②）
     结构不变时只改文字与宽度，交给 CSS transition 平滑过渡。 */
  function structureSig() {
    const dls = state.downloads, act = state.active;
    // 清理已消失的任务的取消标记，避免 Set 无限增长（任务从 active 移除即回收）
    if (state.cancelled.size) {
      const alive = new Set(act.map((x) => x.id).filter(Boolean));
      for (const id of [...state.cancelled]) if (!alive.has(id)) state.cancelled.delete(id);
    }
    /* ★ MEDIA_DUMP（2026-10-13，用户报「视频又重复了」）：把 state.media 的关键字段暴露出来。
       面板 state 是模块作用域、外部读不到 → 只能由引擎自己暴露（本项目一贯做法）。
       用途：看清同一视频为何被分成两行（keyOf 的哪条分支没命中）。 */
    try {
      globalThis.__cfMediaDump = state.media.map((m) => ({
        hash: String(m.hash || ""), type: String(m.type || ""), site: String(m.site || ""),
        title: String(m.title || "").slice(0, 60), realTitle: String(m.__realTitle || "").slice(0, 60),
        duration: Number(m.duration) || 0, origin: String(m.origin || ""), siteHost: String(m.site_host || ""),
        url: String((m.av && m.av.video) || m.master_url || (m.playlist && m.playlist[0] && m.playlist[0].av && m.playlist[0].av.video) || "").slice(0, 90),
        /* keyOf 不在本作用域 → 原来调它抛错被 try 吞掉，dump 整个不生成（实测）。这里去掉。 */
        tiers: (m.playlist || []).length,
        MEDIA_DUMP_V2: 1,
        key: (() => { try { return String(globalThis.__cfKeyOf ? globalThis.__cfKeyOf(m) : "NO_KEYOF").slice(0, 70); } catch (e) { return "ERR:" + String(e.message).slice(0, 40); } })(),
      }));
      /* ★ PAGE_META_DUMP：合并分支 group.pageVideo 的唯一前提是 state.pageMeta.id ——
         它一旦为空，整条"当前页视频的轨合并"就被跳过（老 bug「点下载多出两行」的复发路径）。
         _polctx 在本作用域取不到，所以直接 dump pageMeta。 */
      globalThis.__cfPageMetaDump = {
        hasPageMeta: !!state.pageMeta,
        id: String((state.pageMeta && state.pageMeta.id) || ""),
        duration: Number((state.pageMeta && state.pageMeta.duration) || 0),
        title: String((state.pageMeta && state.pageMeta.title) || "").slice(0, 70),
        tabUrl: String(state.tabUrl || "").slice(0, 80),
        tabTitle: String(state.tabTitle || "").slice(0, 70),
        capsGroup: (() => { try { return JSON.stringify((state.caps && state.caps.group) || null).slice(0, 200); } catch (e) { return ""; } })(),
      };
      globalThis.__cfKeyCtx = { pageId: _polctx && _polctx.pageId, pageDur: _polctx && _polctx.pageDur, pageTitle: String((_polctx && _polctx.pageTitle) || "").slice(0, 60), tabUrl: String(state.tabUrl || "").slice(0, 70) };
    } catch (e) {}
    const rows = state.media.map((m) => {
      const st = stateForUnified(m, dls, act);
      /* ★ [cf-q2] kind 必须反映「卡死」：
         原来 phase1 一律返回 busy，卡死时结构签名不变 → render 的增量守卫
         直接早退 → 行永远停在 busy，看门狗算出来了也画不出来（实测踩到）。 */
      const kind = !st ? 'idle'
        : st.phase === 1 ? (state.cancelled.has(st.id) ? 'cancelled'
            : state.pausedByHash[m.hash] ? 'paused'
            : st.stuck > 0 ? 'failed' : 'busy')
        : st.state;
      /* Q_EMPTY_IN_SIG：把「空 playlist 是否已超时」也编进签名。
         QUALITY_READ_TIMEOUT 到点后会把它从 :r 翻成 :t 一次，
         签名随之改变，render 才会真正重绘出超时提示。
         不加这个的话 8 秒到点签名不变 → render 提前 return → 改了也白改
         （本项目反复踩的坑：渲染路径上依赖时间的东西都要进签名）。 */
      const _qEmpty = (m.playlist && m.playlist.length) ? ""
        : ((Date.now() - ((state.__qEmptyAt && state.__qEmptyAt[m.hash]) || 0)) > 8000 ? ':t' : ':r');
      return JSON.stringify([m.hash, kind, _qEmpty, m.title || "", Number(m.duration) || 0, m.thumbnail || "",
        (m.playlist || []).map((p) => [p.video || "", p.audio || "", p.h, p.w, p.bw,
          p.contentLength, p.audioSize, !!p.audioOnly, p.demuxer || "", p.label || ""])]);
    });
    return [
      String(window.CFDesktop?.revision || 0),
      String(state.caps?.desktop?.enabled === true),
      state.showHistory ? 'H' : 'L',
      String(!!(state.premium && state.premium.blocked) && !state.noticeDismissed),
      String(state.media.length),
      /* ★ [cf-q5] 额度必须进结构签名。
         否则 refreshQuotaBg 拿到新额度后调 render()，会因结构签名没变而**提前 return** ——
         现象：初次打开不显示额度条、额度用尽也不显示升级卡片，
         只有等别的结构化变化（比如点了下载）才顺带画出来。实测踩到。 */
      state.quota ? ('q' + (state.quota.pro ? 'P' : state.quota.remaining)) : 'q-',
      rows.join('|'),
      [state.pageThumb || "", state.pageThumbFor || "", (state.subs && state.subs.thumb) || ""].join("|"),
      // 自定义文件名要进签名，否则改完名不会立刻重绘
      Object.entries(state.names).map(([k, v]) => k + ':' + v).join(','),
      // 「显示全部档位」同理
      Object.keys(state.expandAll).join(','),
      // ★ allShells 必须进签名：列表长度都是 0 时（0 条 vs 4 条被过滤成 0 条），
      //   只看 media.length 会判定「结构没变」→ 走增量更新 → **空态文案不刷新**，
      //   页面停在旧文案「No videos found yet」。实测踩过。
      String(state.allShells),
      // ★ feedList 同理（2026-11-01 踩到同一坑）：tiktok 列表页收敛时，
      //   media.length 0→0、allShells false→false，structureSig 完全不变 →
      //   render() 第一行的增量守卫直接早退，新的列表页空态文案永远画不出来
      //   （现象：tick 探针 fl=true、state 探针 fl=true，但 DOM 还是旧文案 ——
      //    四层探针才定位到是这里的守卫早退，不是 tick 也不是 render 的分支）。
      String(state.feedList),
      String(state.siteHint || ''),   // SITE_HINT_SHOWN：hint 变化要触发重绘
      // ★ [5t17] DRM 提示也要进签名：否则从「有档位的视频」切到「DRM 视频」时
      //   列表长度 1→0、_site.site 都是 'vimeo'，签名不变 → render 增量守卫早退，
      //   专门文案画不出来（与上面 feedList 踩过的是同一个坑）。
      String(state.drmNotice),
      /* ★ SUBS_IN_SIG（实测踩到）：字幕探活是**异步**的 —— 行先渲染、字幕后到。
         字幕数不进签名 → render 的增量守卫早退 → 行不重建 → 格式条永远挂不上
         （诊断实况：gate.subs=0 而 __cfSubsDbg.n=6）。站点字幕（Reddit subsFrom）同理。 */
      String((state.subs && state.subs.tracks && state.subs.tracks.length) || 0) + ':' + String((state.subs && state.subs.id) || '')
        + ':' + String((state.media || []).reduce((n, x) => n + (((x._site && x._site.subs) || []).length), 0)),
      // 站点规则取到档位时标题/来源会变，也进签名
      state.media.map((m) => m.hash + ':' + (m._site ? m._site.site : '')).join(','),
      state.showHistory ? dls.map((d) => d.id + ':' + d.state).join(',') : '',
      String(dls.filter((d) => d.state !== 'in_progress' && mediaForName(d.name)).length),
    ].join('#');
  }

  /** 下载中那一行的状态文字（唯一拼装处，render 与增量更新共用） */
  function buildStatText(st) {
    const parts = [];
    if (st.phase === 1) {
      parts.push({ queuing: 'Preparing…', downloading: 'Downloading',
                   finalizing: 'Finishing up', aborted: 'Cancelling…' }[st.status] || 'Working…');
      if (st.fetched > 0) parts.push(fmtMB(st.fetched / 1048576));
      /* DEDUP_SPEED_IN_BAR：速度不再放进状态行 —— 它已经显示在**进度条内部**了
         （对齐原版做法：原版有专门的 --theme-progressbar-fg token 给条上文字用）。
         状态行只留「已下载体积 + 剩余时间」，避免同一个速度显示两遍。 */
      const mbps = speedOf(st);
      if (mbps > 0) {
        const pct = progressOf(st);
        if (pct != null && pct > 0 && pct < 100 && st.fetched > 0) {
          const totalMB = (st.fetched / 1048576) / (pct / 100);
          const e = fmtETA((totalMB - st.fetched / 1048576) / mbps, isNarrow());
          if (e) parts.push(e);
        }
      }
    } else {
      parts.push('Downloading');
      parts.push(`${fmtMB(st.got)} / ${st.total > 0 ? fmtMB(st.total) : '…'}`);
    }
    return parts.join('  ·  ');
  }

  /* 行状态环形日志（诊断用）。
     用途：一次性回答「面板到底有没有进过下载态」——
     之前只能从外部猜（截图、DOM 单点采样），而面板每 900ms 整块重绘，
     外部采样很容易错过短暂的 busy 态。
     每次 renderRow / updateDynamic 记一条：类名、是否有 .prog、status、phase。

     ★ 必须同时写一份到 **DOM**，不能只挂 window：
       面板是 content script，跑在 isolated world，它的 `window` 与页面主世界
       不是同一个 JS context —— CDP Runtime.evaluate 在主世界求值，
       `window.__cfRowTrace` 永远是 undefined（踩过一次：日志全空，
       一度以为埋点没执行，其实是读不到）。
       `<script type="application/json">` 的 textContent 主世界能直接读到。 */
  function cfTraceRow(row, st, phase) {
    try {
      const L = (window.__cfRowTrace || (window.__cfRowTrace = []));
      L.push({
        t: Math.round(performance.now()),
        cls: row ? String(row.className).replace(/\s+/g, ' ') : '(无行)',
        prog: !!(row && row.querySelector('.mbarrow .prog')),
        // 操作区按钮文字：暂停/取消/继续都从这行渲染，测试断言直接读它，
        // 就不用去轮询实时 DOM（会错过短暂状态，实测已经错过一次）
        btns: row ? [...row.querySelectorAll('.mbarrow .mini, .mdone .mini')]
          .map((b) => b.textContent.trim()).join('') : '',
        status: st ? String(st.status || '') : '',
        phase: phase || 0,
      });
      if (L.length > 80) L.splice(0, L.length - 80);
      let n = document.getElementById('cf-row-trace');
      if (!n) {
        n = document.createElement('script');
        n.type = 'application/json'; n.id = 'cf-row-trace';
        (document.head || document.documentElement).appendChild(n);
      }
      n.textContent = JSON.stringify(L);
    } catch { /* 诊断代码，任何异常都不许影响主流程 */ }
  }

  function updateDynamic() {
    const dls = state.downloads, act = state.active;
    for (const m of state.media) {
      const st = stateForUnified(m, dls, act);
      if (!st) continue;
      const row = document.querySelector(`#cf-v3 .mrow[data-hash="${m.hash}"]`);
      if (!row) continue;
      cfTraceRow(row, st, st.phase);
      if (!row.classList.contains('busy')) continue;

      const pct = progressOf(st);
      const bar = row.querySelector('.mbarrow .prog');
      /* UNKNOWN_CLASS_SYNC：进度一旦已知就必须摘掉 unknown，否则条纹动画一直转。
         实测用户报「动画太丑 / 只在等待期间加载」：到 18% 时 class 仍是
         "prog unknown"，动画与填充条两个动效叠在一起。
         原来 updateDynamic 只改宽度和文字，从不碰 class。 */
      if (bar) {
        const _unk = (pct == null);
        if (bar.classList.contains('unknown') !== _unk) bar.classList.toggle('unknown', _unk);
      }
      const fill = row.querySelector('.mbarrow .prog i');
      const pctEl = row.querySelector('.mbarrow .pct');
      if (bar && fill) {
        // 轨道始终可见，只改填充宽度；width 有 transition 过渡 → 平滑不闪。
        // 不用 indeterminate 位移动画，也不在「未知↔已知」之间切换显示与否。
        const w = pct != null ? pct : 0;
        if (fill.__w !== w) { fill.__w = w; setFillLeft(fill, w); }
      /* SPEED_IN_BAR：增量刷新条内速度与百分比 */
      const _spdIn = bar.querySelector('.spd-in');
      if (_spdIn) {
        const _sv = _spdIn.querySelector('.sv');
        const _pv = _spdIn.querySelector('.pv');
        if (_sv) fillBarText(_sv, st, pct);   /* PCT_COMPUTE_ONCE：复用上面算好的 pct */
        if (_pv) _pv.textContent = w != null ? w + "%" : "";
      }
        if (pct != null) bar.setAttribute('aria-valuenow', String(pct));
      }
      if (pctEl) {
        const t = pct != null ? pct + '%' : '—';
        if (pctEl.textContent !== t) pctEl.textContent = t;
      }
      // 状态行整体替换文字：一次 textContent 赋值，不增删节点
      const stat = row.querySelector('.mstat');
      if (stat) {
        const txt = buildStatText(st);
        if (stat.textContent !== txt) stat.textContent = txt;
      }
    }
  }

  /* ---------------- 设置覆盖层的「返回」 ----------------
     ★ 2026-10-30 修复用户报的「点设置后返回键无效」。

     原来的逻辑是「原版 shadow 里找到返回类按钮就不注入兜底」，**这是错的**：
     原版那个按钮依赖**设置页内部的历史栈**，而我们**总是从弹窗直接打开设置**
     （栈是空的），所以它必然点不动。
     实测（design/diag-settings.mjs）：按钮可见、61×25、点击后
     `cf-settings-open` 仍在、com-settings 仍盖着、`#cf-v3` 仍 display:none。

     修法：
       ① 把原版那个坏掉的返回控件**隐藏**（免得用户去点一个点不动的东西）；
       ② 无条件注入一个确定可用的（它直接移除 `cf-settings-open`，
          而该 class 就是「#cf-v3 隐藏 / 设置面板显示」的唯一开关）；
       ③ Esc 继续可用。

     ★ 注入的元素用 **<div role=button> 而不是 <button>**：
       原版对所有 button 施加了带 !important 的 display/width 规则，
       实测 CSS 类 / cssText / 内联 setProperty(...,'important') 三种写法轮番上，
       computed 始终是 `display:flex; width:1010px` —— 固定定位的按钮被撑满，
       横着盖住设置面板顶部一整条。换成 div 直接绕开 button{} 这套规则。
       无障碍用 role=button + tabindex + Enter/Space 补齐。 */
  const CLOSE_ID = 'cf-settings-close';

  /* ---------------- 把 V3 样式送进 shadow root ----------------
     ★ 2026-10-30 关键修复：设置面板在 com-settings 的 **shadow root** 里，
       而我们的 CSS 注入在顶层 <head>。外层样式表**选不中 shadow 内部的元素**
       （`com-settings .roundedbox` 这类选择器全部落空）——
       所以之前给设置面板写的所有样式规则其实一直没生效。
       原版之所以往每个 <style>（都在 shadow root 内的 template 里）各复制一份主题，
       目的正是让样式能进 shadow；我们改成「只注入一次」后省了体积，
       但也一并丢了设置面板的样式，所以改用这里**显式注入 shadow**，两者兼得。 */
  const SHADOW_CSS_ID = 'cf-settings-shadow-css';
  function injectIntoSettingsShadow() {
    const cs = document.querySelector('com-settings');
    if (!cs || !cs.shadowRoot) return;          // shadow 还没就绪，下轮再试
    const sr = cs.shadowRoot;
    // ★ 幂等检查必须走 shadowRoot —— 加到 shadow tree 里的元素，
    //   document.getElementById **查不到**（之前就是这里没查对，
    //   结果每次都重复注入，22 份 82KB 塞进同一个 shadow）。
    //   ★ 但顶层已注入时**不能直接 return** —— 内层 shadow 可能后来才出现
    //   （设置面板是两层 shadow，2026-11 加），需要继续往下补。
    const topHas = !!sr.getElementById(SHADOW_CSS_ID);
    const src = document.getElementById('cf-v3-css');
    if (!src) return;
    /* ★ 前缀映射必须把「打开状态」也一起搬过去。
       之前只把 `html body.cf-settings-open com-settings` 换成 `:host`，
       结果 `html body.cf-settings-open com-settings { display:block !important }`
       变成 `:host { display:block !important }` —— **无条件显示**，
       于是关掉设置后 com-settings 仍然 display:block（实测 cls=0 而 disp=block），
       verify-toolbar 的「设置可关闭」就是被这个挂掉的。
       正确做法：`:host(.cf-settings-open)` —— `:host()` 支持带参数，
       匹配「宿主元素带该 class」的情况，条件和原来一一对应。 */
    const strip = (css) => css
      .replace(/html\s+body\.cf-settings-open\s+com-settings\s*/g, ':host(.cf-settings-open) ')
      .replace(/html\s+body\s+com-settings\s*/g, ':host ')
      .replace(/html\s+body\.cf-settings-open\s*/g, ':host(.cf-settings-open) ');
    const theme = [...document.querySelectorAll('style[data-cf-theme]')]
      .map((s) => s.textContent || '').join('\n');
    /* ★ 主题变量的搬运方式也踩了坑：一开始从 getComputedStyle(documentElement)
       读，实测全是空的 —— 因为**所有变量都定义在 `#cf-v3{…}` 里**（主面板元素），
       而不是 `:root`。设置面板在 com-settings 的 shadow 里，
       压根没有 #cf-v3 祖先，所以 var(--surface-2) 之类全部解析失败
       （表现是那条属性直接退回初始值：圆角 0、背景透明）。
       现在改成**直接从 CSS 源文本里截出 `#cf-v3{…}` 那一整块**，
       原样写进 shadow 的 :root —— 变量定义和值都跟着过去，
       连 light-dark() 依赖的 --cf-accent-h 等也一并带上。 */
    const all = theme + '\n' + (src.textContent || '');
    const varBlocks = [];
    for (const re of [/#cf-v3\s*\{([^}]*)\}/g, /:root\s*\{([^}]*)\}/g, /html\s*\{([^}]*)\}/g]) {
      let m;
      while ((m = re.exec(all))) { if (m[1] && m[1].includes('--')) varBlocks.push(m[1]); }
    }
    /* 变量块要写成 `:host` 而不是 `:root` ——
       `:root` 特指文档根元素 <html>，**shadow tree 内不存在这个元素**，
       所以 `:root{--surface-2:…}` 在 shadow 里匹配不到任何东西，
       实测变量全部解析失败（getPropertyValue 返回空，var() 直接失效）。
       `:host` 才是 shadow 里指向宿主元素 com-settings 的正确选择器。
       两个都写上：`:host` 为主，`:root` 兜底某些环境。 */
    const st = document.createElement('style');
    st.id = SHADOW_CSS_ID;
    st.textContent = (varBlocks.length ? `:host,:root{${varBlocks.join(';')}}\n` : '')
      + strip(all);
    if (!topHas) sr.appendChild(st);          // 顶层只插一次（否则每轮重复追加）

    /* ★★ 2026-11 关键修复：设置面板是**两层 shadow**（com-settings 顶层 +
     *   组件自己的内层）。原来只往顶层注入，内层完全拿不到样式 ——
     *   实测内层的 4 个语言按钮（button_move_lang_up/down、button_add_lang/
     *   button_remove_lang）min-height 仍是 auto、高 23px < 24px 可点击下限，
     *   顶层那条 :host(.cf-settings-open) button 也命中不到它们
     *   （内层的 :host() 指的是**内层宿主**，不带那个 class）。
     *   结论：CSS 改对选择器也没用，**必须把样式送进每一层 shadow**。 */
    (function intoNestedShadows(root, depth) {
      if (depth > 3) return;
      for (const el of root.querySelectorAll('*')) {
        const inner = el.shadowRoot;
        if (!inner) continue;
        if (!inner.getElementById(SHADOW_CSS_ID)) {
          const s2 = document.createElement('style');
          s2.id = SHADOW_CSS_ID;
          s2.textContent = st.textContent;
          inner.appendChild(s2);
        }
        intoNestedShadows(inner, depth + 1);
      }
    })(sr, 0);
  }
  // shadow root 是异步就绪的，轮询几次；设置每次打开都会重新检查（幂等）
  function ensureSettingsShadowCss() {
    const cs = document.querySelector('com-settings');
    // ★ 顶层有样式**不等于**完成：内层 shadow 可能稍后才创建（两层 shadow）。
    //   所以这里不能因为顶层已注入就整体早退，否则内层永远缺样式。
    const topOk = cs && cs.shadowRoot && cs.shadowRoot.getElementById(SHADOW_CSS_ID);
    if (!topOk) injectIntoSettingsShadow();
    if (!topOk) {
      let n = 0;
      const iv = setInterval(() => {
        const c = document.querySelector('com-settings');
        if ((c && c.shadowRoot && c.shadowRoot.getElementById(SHADOW_CSS_ID)) || ++n > 20) {
          clearInterval(iv); return;
        }
        injectIntoSettingsShadow();
      }, 150);
    }
    // 持续把样式补进新出现的内层 shadow（幂等：已有则跳过）
    let k = 0;
    const iv2 = setInterval(() => {
      const c = document.querySelector('com-settings');
      if (!c || !c.shadowRoot) { if (++k > 30) clearInterval(iv2); return; }
      injectIntoSettingsShadow();
      if (++k > 30) clearInterval(iv2);
    }, 400);
  }

  function closeSettings() {
    document.body.classList.remove('cf-settings-open');
    // host 上的也要摘掉，否则 `:host(.cf-settings-open){display:block}` 仍生效、面板关不掉
    try { document.querySelector('com-settings')?.classList.remove('cf-settings-open'); } catch {}
    document.getElementById(CLOSE_ID)?.remove();
  }
  function ensureSettingsClose() {
    // ★ 样式注入要在这里做，不能放在 ensureSettingsClose() 里 ——
    //   后者开头就有 `if (CLOSE_ID 存在) return`，而返回键早就注入过了，
    //   放在它后面等于永远执行不到（实测 injected:false，样式全没进 shadow）。
    ensureSettingsShadowCss();
    if (document.getElementById(CLOSE_ID)) return;
    const cs = document.querySelector('com-settings');
    // ① **移除**原版那个点不动的返回控件（不是隐藏 —— 留着会让
    //    「返回入口不重复」这类断言失败，用户按 Tab 也还能 Tab 到它）。
    //    ★ 付费区（#box_account_not_linux / #button_copy / #premium_button）
    //      已在构建阶段从模板里删掉了（build-fork 5s 步），这里不用再管。
    try {
      if (cs && cs.shadowRoot) {
        for (const el of cs.shadowRoot.querySelectorAll('button,a,[role="button"]')) {
          const t = (el.textContent || '') + '|' + (el.getAttribute('aria-label') || '')
            + '|' + (el.title || '');
          if (/返回|\bback\b|‹|关闭|\bclose\b/i.test(t)) { el.remove(); break; }
        }
      }
    } catch { /* shadow 未就绪就跳过，下次再试 */ }
    // ② 注入自己的返回控件
    const b = document.createElement('div');
    b.id = CLOSE_ID;
    b.className = 'cf-setback';
    b.setAttribute('role', 'button');
    b.setAttribute('tabindex', '0');
    b.setAttribute('aria-label', 'Close settings and go back');
    b.textContent = '‹  Back';
    b.addEventListener('click', closeSettings);
    b.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); closeSettings(); }
    });
    const RS = [
      ['position', 'fixed'], ['left', '10px'], ['top', '10px'], ['z-index', '260'],
      ['display', 'flex'], ['align-items', 'center'], ['justify-content', 'center'],
      ['width', 'max-content'], ['min-width', '0'], ['max-width', 'none'],
      ['height', '30px'], ['padding', '0 12px'], ['border-radius', '999px'],
      ['font-size', '12px'], ['font-weight', '600'], ['line-height', '1'],
      ['cursor', 'pointer'], ['white-space', 'nowrap'], ['user-select', 'none'],
      ['box-sizing', 'content-box'],
      ['background', 'var(--surface-2)'], ['border', '1px solid var(--line)'],
      ['color', 'var(--fg)'], ['box-shadow', '0 2px 8px rgba(0,0,0,.18)'],
    ];
    for (const [k, v] of RS) { try { b.style.setProperty(k, v, 'important'); } catch {} }
    document.body.append(b);
  }
  function escClose(e) {
    if (e.key === 'Escape' && document.body.classList.contains('cf-settings-open')) closeSettings();
  }
  document.addEventListener('keydown', escClose);

  /** 下拉里展示哪些档位
      实测 YouTube 有 20 个选项，展开后几乎占满屏幕，而且大量重复：
      同分辨率不同码率（2160p 61MB 与 2160p 195MB）、体积几乎一样的相邻档
      （720p 16.6MB 与 15.7MB）。用户反馈「为什么又这么多选择」。
      策略：按分辨率归并，每组只留「最高」和「最低」两档，
            且两档体积差异 <15% 时只留最高（低的那档没有实际意义）。
      被折叠的档位不会丢失——用户可以在设置里关闭精简。 */
  function listForSelect(playlist, media, expandAll) {
    if (expandAll) return playlist.map((p, i) => ({ p, i }));
    if (!playlist || playlist.length <= 6) return playlist.map((p, i) => ({ p, i }));
    const groups = new Map();
    playlist.forEach((p, i) => {
      const key = p.h || Math.round((p.bw || 0) / 100000);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ p, i });
    });
    const keep = [];
    for (const arr of groups.values()) {
      arr.sort((a, b) => (b.p.bw || 0) - (a.p.bw || 0));
      if (arr.length === 1) { keep.push(arr[0]); continue; }
      const hi = arr[0], lo = arr[arr.length - 1];
      const hiS = qualitySize(hi.p, media) || 0;
      const loS = qualitySize(lo.p, media) || 0;
      /* ★ [cf-q1] 无体积可比时退回码率。
         抖音/快手这类站点不给 contentLength，原来 hiS/loS 都是 0 →
         (hiS > 0 && loS > 0) 不成立 → 走 else → **同一分辨率的两个流被同时保留**，
         标签完全重复（实测抖音 2160p×2 / 1440p×2 / 1080p×2 / 720p×2 / 576p×2），
         用户根本分不清该选哪个。
         现在：体积可比就比体积；不能比就比码率；两者都没有才视为同一个（只留一条）。 */
      const hiB = Number(hi.p.bw) || 0, loB = Number(lo.p.bw) || 0;
      const tooClose = (hiS > 0 && loS > 0) ? (hiS / loS < 1.15)
                     : (hiB > 0 && loB > 0) ? (hiB / loB < 1.15)
                     : true;
      if (tooClose) keep.push(hi);
      else { keep.push(lo); keep.push(hi); }
    }
    // 按分辨率降序（无分辨率的按码率降序），恢复到有序
    return keep.sort((a, b) => {
      const ha = a.p.h || 0, hb = b.p.h || 0;
      if (ha && hb) return hb - ha;
      return (b.p.bw || 0) - (a.p.bw || 0);
    });
  }

  /* ---------------- 完成/历史列表（可复用于底部区与历史视图） ---------------- */

  /* 按下载文件名回查**本页**媒体。
     历史要「只显示本页」，靠的就是这个匹配 —— chrome.downloads 返回的是整个
     profile 的记录，别的页面下的视频会混进来（用户要求去掉）。
     匹配口径和 stateFor 一致：浏览器给重名文件加 " (N)" 后缀，前缀形式也认。 */
  function mediaForName(name) {
    const base = S(name).replace(/\.[^.]+$/, '').trim().toLowerCase();
    if (!base) return null;
    return state.media.find((x) => {
      const a = S(x.title).trim().toLowerCase();
      const n = state.names[x.hash] ? S(state.names[x.hash]).trim().toLowerCase() : '';
      return [a, n].some((c) => c && (c === base || c.startsWith(base + ' (') || base.startsWith(c + ' (')));
    }) || null;
  }

  /* 历史行的封面：先查开下时持久化的映射（跨页面也能配上），
     再退回本页媒体。都没有才显示渐变占位。 */
  function thumbFor(name) {
    const base = S(name).replace(/\.[^.]+$/, '').trim().toLowerCase();
    const t = base && state.thumbs && state.thumbs[base];
    if (t) return { thumbnail: t };
    return mediaForName(name);
  }

  function buildHistoryList(preset) {
    const dls = state.downloads;
    /* HISTORY_NOT_GATED_BY_MEDIA：历史不再要求「文件名能匹配到当前页面的媒体」。
       原来那道 mediaForName 门槛导致：换页/关页后，或文件名是 UUID 兜底时，
       已完成的下载全被过滤掉 —— 面板显示「0 items · Nothing completed yet」，
       而 chrome.downloads 里明明有 state=complete 的记录（用户反馈「没有历史记录」）。
       历史本来就该独立于当前页面；封面匹配不上时用渐变占位。 */
    const hist = preset || dls.filter((d) => d.state !== 'in_progress');
    const hl = el('div', 'histlist');
    hl.setAttribute('role', 'list');
    hl.setAttribute('aria-label', 'Completed downloads');
    if (!hist.length) {
      hl.append(emptyBlock('Nothing completed yet',
        'Finished downloads show up here so you can open the folder again.'));
      return hl;
    }
    hist.slice().reverse().forEach((it, i) => {
      const r = el('div', 'histrow');
      r.setAttribute('role', 'listitem');
      // 缩略图：按文件名取封面。之前传 null → 只有渐变占位块，看着像加载失败。
      r.append(makeThumb(thumbFor(it.name), i, null));
      const t = el('div', 'txt');
      t.append(el('div', 't', it.name),
        el('div', 's', `${fmtMB(it.got || it.total)} · ${it.state === 'complete' ? 'Saved' : 'Failed'}`));
      r.append(t);
      const b = el('button', 'mini', it.state === 'complete' ? '📂' : '↻');
      b.setAttribute('aria-label', it.state === 'complete'
        ? 'Show ' + it.name + ' in folder' : 'Retry ' + it.name);
      b.title = it.state === 'complete' ? 'Show in folder' : 'Retry';
      b.onclick = () => {
        if (it.state === 'complete') { try { chrome.downloads.show(it.id); } catch {} }
        else { chrome.downloads.resume(it.id).catch(() => {}); toast('Retrying…'); }
      };
      r.append(b);
      hl.append(r);
    });
    return hl;
  }

  /* ---------------- 免费版限制状态（按需提示） ----------------
     原来我写成「第一次下载成功就弹 Free plan 提示」，那是错的：
     下载明明成功了却提示受限，用户莫名其妙。
     扩展自己在 session state 里维护 advertize_premium = {advertize, blocked, snooze}
     （源码 Gy 的拦截分支里 ke(C => C.advertize_premium = {advertize:!0, blocked:!0, snooze:!0})），
     只有 blocked 才是「真的被拦住」，再叠加 notifications 里的 limit 类通知做交叉确认。 */
  async function readPremium() {
    try {
      const st = await chrome.storage.session.get('global_session_state');
      const v = st?.global_session_state?.__serde_val || {};
      const ap = unpack(v.advertize_premium) || {};
      const notes = unpack(v.notifications);
      /* ★ PREPARE_FAIL：把 SW 的 download_error 通知收成 { download_id → 时间戳 }。
         必须在**每次 tick** 里做（readPremium 与 readDownloads 等在同一个 Promise.all 里），
         否则准备阶段失败要等下一次状态变化才被发现。 */
      try {
        const _vals = (notes instanceof Map) ? [...notes.values()]
          : (notes && typeof notes === 'object' ? Object.values(notes) : []);
        state.pendErr = state.pendErr || {};
        for (const _raw of _vals) {
          const _n = unpack(_raw) || _raw;
          if (!_n || _n.type !== 'download_error') continue;
          const _id = String(_n.download_id || '');
          const _ts = Number(_n.timestamp) || 0;
          /* ★ PREPARE_FAIL_MSG：连原因一起收 —— 行上的失败文案要说真实原因，
             而不是看门狗的兜底话术「文件名或磁盘问题」。 */
          if (_id && _ts) {
            const _old = state.pendErr[_id];
            if (!_old || _ts >= Number(_old.at || 0)) state.pendErr[_id] = { at: _ts, msg: String(_n.details || '').slice(0, 120) };
          }
        }
      } catch (e) {}
      let hasLimit = false;
      if (notes instanceof Map) {
        hasLimit = [...notes.keys()].some((k) => /limit|premium|no_youtube/i.test(String(k)));
      } else if (notes && typeof notes === 'object') {
        hasLimit = Object.keys(notes).some((k) => /limit|premium|no_youtube/i.test(k));
      }
      return {
        /* ★ 本地版已是 Pro（license.js 的 status() 恒 pro），
         所以这个「受限」提示不该再出现。
         原来只看 SW 写的 advertize_premium.blocked，而那是**硬编码 false** 的
         —— 于是 notice 的 visible 判定与实际授权状态脱节，
         实测 Pro 状态下依然挂着 "You have reached the download limit"。
         改成：Pro 时一律 blocked=false。 */
      blocked: !(await isProSafe()) && ap.blocked === true,
        snooze: ap.snooze === true,          // 用户已忽略过
        hasLimit,
      };
    } catch { return { blocked: false, snooze: false, hasLimit: false }; }
  }

  /* ---------------- 空态块 ---------------- */
  /* 图标一律用**内联 SVG**，不再用 Unicode 符号。
   为什么：Unicode 图标的字形完全取决于系统字体，跨机器不可控 ——
   实测 ⌸(U+2338) 在 Edge 里被 fallback 成了彩色 emoji 文件夹，
   ⎇(U+2387) 渲染成了汉字「文」，◍ 渲染成了条纹圆，等于越修越糟。
   SVG 的尺寸、线宽、端点样式全部由 CSS 控制，跨平台一致。 */
const ICON_PATHS = {
  /* ICON_REDRAW：Popup：窗口 + 右侧浮层小块 */
  /* ICON_REDRAW2：Popup：在新窗口打开（方框+外箭头） */
  /* ICON_REDRAW3：Popup：卡片浮层（叠放两矩形，上实心） */
  dock: '<rect x="1.5" y="6" width="8.6" height="7.6" rx="1.6"/><rect x="6.2" y="2.4" width="8.3" height="6.4" rx="1.5" fill="currentColor" stroke="none"/>',
  /* ICON_REDRAW：Sidebar：窗口 + 右半实心（侧栏） */
  /* ICON_REDRAW2：Sidebar：面板靠右（右竖条实心） */
  dockR: '<rect x="1.8" y="3.2" width="12.4" height="9.6" rx="1.8"/><path d="M9.6 3.2h2.8a1.8 1.8 0 0 1 1.8 1.8v6a1.8 1.8 0 0 1-1.8 1.8H9.6z" fill="currentColor" stroke="none"/>',
  pencil:  '<path d="M11.5 2.5l2 2L6 12l-2.6.6L4 10z"/>',
  // 字幕：三条横线（原 globe 线条太细，17px 下几乎不可见；且地球仪并不表示"字幕"）
  /* ICON_REDRAW：字幕：框内两行（原三横线像菜单） */
  sub: '<rect x="1.8" y="4" width="12.4" height="8" rx="1.6"/><path d="M4.4 7h4.6M4.4 9.4h7.2"/>',
  clock:   '<circle cx="8" cy="8" r="5.6"/><path d="M8 4.8V8l2.2 1.6"/>',
  // 文件夹：加折角 + 内部分隔线（原来只有外框，缩小后像一本书）
  folder:  '<path d="M1.8 12.6V4.1h4.5l1.5 1.9h6.4v6.6z"/><path d="M1.8 8.4h12.4"/>',
  // 垃圾桶：桶身 + 两道竖纹（原版只有轮廓，辨识度低）
  trash:   '<path d="M2.9 4.6h10.2"/><path d="M6.2 4.6V3h3.6v1.6"/><path d="M4.3 4.6l.6 8.4h6.2l.6-8.4"/><path d="M6.6 6.9v3.5M9.4 6.9v3.5"/>',
  help:    '<circle cx="8" cy="8" r="5.8"/><path d="M6.3 6.3a1.8 1.8 0 113 2.2c-.6.4-.9.8-.9 1.6v.3"/><circle cx="8.4" cy="12" r=".7" fill="currentColor" stroke="none"/>',
  /* ICON_REDRAW4：设置：真齿轮（外圈 + 轮毂 + 8 齿咬住圈边）。
     上一版是「圆 + 六根辐射线」，视觉上是太阳/星号，不像齿轮（对照竞品底栏截图改）。 */
  sliders: '<circle cx="8" cy="8" r="5.2"/><circle cx="8" cy="8" r="2.1"/><path d="M8 1.4v1.4M8 13.2v1.4M1.4 8h1.4M13.2 8h1.4M3.35 3.35l.95.95M11.7 11.7l.95.95M12.65 3.35l-.95.95M4.3 11.7l-.95.95"/>',
  // 空状态：下箭头落进托盘（原来用 ◍ 字符，渲染成条纹圆，很难看）
  /* UI 评审：空态原来一律用「下载托盘」，语义指向「下载」而不是「没发现视频」。
     给「本页没有视频」这类空态单独一个视频图标。 */
  video:   '<rect x="1.8" y="3.6" width="12.4" height="8.8" rx="1.5"/><path d="M6.8 6.2l4 1.8-4 1.8z"/>',
  tray:    '<path d="M8 2.6v6.2"/><path d="M5.2 6.4L8 9.2l2.8-2.8"/><path d="M2.8 11.2v1.3c0 .5.4.9.9.9h8.6c.5 0 .9-.4.9-.9v-1.3"/>',
  // 并发：三根长短不一的横线 + 箭头，表达「同时开几条连接」。
  // 原来用 ⇉ 字符，渲染出来像「双向箭头/交换」，完全不表达并发（UI 评审点名的）。
  /* ICON_REDRAW：并发：双流 + 双箭头 */
  par: '<path d="M2.4 5.4h7.4M2.4 10.6h7.4"/><path d="M12 3.4l2.4 2-2.4 2M12 8.6l2.4 2-2.4 2"/>',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICON_PATHS[name] || '';
  return svg;
}

  /* ★ [cf-q5] 免费额度条
     · Pro 或接口不可用 → 什么都不显示（绝不因为我们的服务挂了就打扰用户）
     · 还有次数 → 一行小字 + Upgrade
     · 用尽     → 升级卡片（不弹窗打断，就地显示） */
  function openMembership() {
    try { chrome.tabs.create({ url: chrome.runtime.getURL('content/clipforge-membership.html') }); }
    catch (e) { try { window.open('../content/clipforge-membership.html'); } catch (e2) {} }
  }
  function licenseApi() {
    try { return (typeof CF_License !== 'undefined' && CF_License) || (window.CF_License) || null; }
    catch (e) { return null; }
  }
  /** 同步读缓存值（不发网络）——渲染路径专用 */
  function readQuotaSync() {
    try {
      const CL = licenseApi();
      const q = (CL && typeof CL.quotaCached === 'function') ? CL.quotaCached() : null;
      return (q && q.ok !== false) ? q : (state.quota || null);
    } catch (e) { return state.quota || null; }
  }
  /** 后台刷新（带并发保护，不阻塞渲染） */
  let quotaRefreshing = false;
  function refreshQuotaBg() {
    if (quotaRefreshing) return;
    const CL = licenseApi();
    if (!CL || typeof CL.quota !== 'function') return;
    quotaRefreshing = true;
    Promise.resolve(CL.quota()).then((q) => {
      quotaRefreshing = false;
      if (!q || !q.ok) return;
      const a = state.quota || {};
      state.quota = q;
      // 只有真正变化才重绘，避免无谓刷新
      if (a.remaining !== q.remaining || !!a.pro !== !!q.pro || !!a.offline !== !!q.offline) render();
    }).catch(() => { quotaRefreshing = false; });
  }
  function quotaBar() {
    const q = state.quota;
    if (!q || q.offline || !q.ok || q.pro) return null;   // 静默
    const limit = Number(q.limit) || 0;
    const left = Number(q.remaining);
    if (!Number.isFinite(left)) return null;
    if (left > 0) {
      const bar = el('div', 'cfquota');
      bar.append(el('span', 'cfquota-t', 'Free plan · ' + left + ' of ' + limit + ' downloads left today'));
      const up = el('button', 'mini', 'Upgrade');
      up.setAttribute('aria-label', 'Upgrade to Pro');
      up.onclick = openMembership;
      bar.append(up);
      return bar;
    }
    const card = el('div', 'cfquota cfquota-full');
    card.append(el('div', 'cfquota-t', 'Daily free limit reached'));
    card.append(el('div', 'cfquota-d',
      'You\u2019ve used all ' + limit + ' free downloads today. Pro gives you unlimited downloads, '
      + 'batch URL queues. View your plan for current pricing and billing terms.'));
    const up = el('button', 'primary', 'Upgrade to Pro');
    up.onclick = openMembership;
    card.append(up);
    return card;
  }

  /** 取消尚未完成的下载时，释放此前预留的免费额度。 */
  function releaseQuotaForHash(hash) {
    const key = String(hash || '');
    const tickets = state.qtickets;
    const ticket = tickets && tickets[key];
    if (!ticket) return;
    const CL = licenseApi();
    if (!CL || typeof CL.quotaRelease !== 'function') return;
    delete tickets[key];
    Promise.resolve().then(() => CL.quotaRelease(ticket)).then((q) => {
      if (!q || q.ok !== true) {
        if (state.qtickets && !state.qtickets[key]) state.qtickets[key] = ticket;
        return;
      }
      state.quota = q;
      state.__sig = '';
      render();
    }).catch(() => {
      if (state.qtickets && !state.qtickets[key]) state.qtickets[key] = ticket;
    });
  }

  /** 打开自研设置 —— **面板内覆盖层**（用户指令：不新开标签/弹窗，在视频页面板内操作）。
      设置页本体仍在 content/clipforge-settings.html，用同源 iframe 装进来
      （脚本/存储/主题全通），顶栏给 [← 返回][Settings][✕] 与 Esc —— 关掉即回面板。 */
  function openSettingsPage() {
    if (document.getElementById('cf-setwrap')) return;          // 已开 → 不重复叠
    const previousFocus = document.activeElement;
    const onMessage = (event) => { if (event.source === ifr.contentWindow && event.origin === location.origin && event.data?.cfOpenBatch === true) { close(); startBatchFlow(); } };
    const close = () => { window.removeEventListener('message', onMessage); try { document.getElementById('cf-setwrap').remove(); if (previousFocus?.isConnected) previousFocus.focus(); } catch (e) {} };
    const wrap = document.createElement('div');
    wrap.id = 'cf-setwrap';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-label', 'Settings');
    wrap.setAttribute('aria-modal', 'true');
    wrap.tabIndex = -1;
    wrap.onkeydown = (e) => { if (e.key === 'Escape') close(); };
    const bar = el('div', 'sw-bar');
    const back = el('button', 'sw-btn', '←');
    back.setAttribute('aria-label', 'Back'); back.title = 'Back to videos';
    back.onclick = close;
    const title = el('span', 'sw-t', 'Settings');
    const x = el('button', 'sw-btn', '✕');
    x.setAttribute('aria-label', 'Close settings'); x.title = 'Close settings';
    x.onclick = close;
    bar.append(back, title, x);
    const ifr = document.createElement('iframe');
    ifr.className = 'sw-frame';
    ifr.title = 'Settings';
    ifr.src = chrome.runtime.getURL('content/clipforge-settings.html');
    ifr.addEventListener('load', () => { try { ifr.contentDocument.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); close(); } }); } catch {} });
    window.addEventListener('message', onMessage);
    wrap.append(bar, ifr);
    document.body.append(wrap);
    try { wrap.focus(); } catch (e) {}
  }

function emptyBlock(title, desc, iconName) {
    const em = el('div', 'empty');
    const ico = el('div', 'empty-ico');
    /* UI_FIX：默认仍是下载托盘，但「没发现视频」这类空态传 iconName='video' ——
       托盘图标表示「去下载」，用它表示「没有视频」是错误信号（UI 评审点名）。 */
    ico.appendChild(icon(iconName || 'tray'));
    em.append(ico, el('div', 'empty-t', title), el('div', 'empty-d', desc));
    return em;
  }

  /* ---------------- 视频行（一个视频 = 一行） ----------------
     一行内解决「选清晰度 → 下载 → 看进度」全流程，状态就地替换操作区：
       未下载    [清晰度 ▾]  [↓ Download]
       下载中    状态 · 速度 · 剩余时间 + 进度条 + 取消
       已完成    ✓ Saved · 大小 + 在文件夹中显示
       失败      重试                                          */
  function mediaRow(m, i, st) {
    const row = el('div', 'mrow');
    row.setAttribute('role', 'listitem');
    // 增量更新（updateDynamic）靠它定位到具体这一行
    row.dataset.hash = m.hash;
    /* DIAG_DUR：临时诊断属性 —— 查「有时长却不显示」到底卡在哪。 */
    try { row.dataset.dur = String(m.duration); row.dataset.type = String(m.type || "");
      row.dataset.nsrc = String(m.mergedSources || 1); row.dataset.npl = String((m.playlist || []).length);
      row.dataset.ts = String(Number(m.ts) || 0); row.dataset.real = String(m.__realTitle || '').slice(0, 40); } catch (e) {}
    const busy = st && !st.stuck && (st.phase === 1
      ? !/^(done|complete)$/i.test(st.status || '')
      : st.state === 'in_progress');
    const doneOk = st && ((st.phase === 1 && /^(done|complete)$/i.test(st.status || ''))
      || (st.phase === 2 && st.state === 'complete'));
    // ★ [cf-q2] 除了 chrome.downloads 的中断，phase1 卡死也算失败
    const failed = st && ((st.phase === 2 && st.state === 'interrupted') || st.stuck > 0);
    // 用户点过 ✕ 的任务，绝不能再显示成「Saved」，也**不能继续装作在下载**。
    // 实测（design/verify-cancel.mjs）：点 ✕ 后 SW 把状态置为 finalizing，
    //   而 download_progress 处理器遇到 finalizing 就不再更新 percent/字节数，
    //   worker 的 abort 在 HLS 路径上并不可靠 —— 任务会**一直卡在 finalizing**，
    //   字节数冻结，最后落成 done，于是 UI 把半截文件当成品渲染成 Saved。
    // 所以这里不依赖 SW 的终态：用户点了取消，这一行立刻按「已取消」渲染。
    const cancelledByUser = !!(st && st.id && state.cancelled.has(st.id));
    const pausedByUser = !!(state.pausedByHash[m.hash] && !cancelledByUser);
    const showBusy = busy && !cancelledByUser && !pausedByUser;
    if (showBusy) row.classList.add('busy');
    cfTraceRow(row, st, st ? st.phase : 0);   // 埋点：见 cfTraceRow 注释（覆盖全量重建路径）
    if (doneOk) row.classList.add('done');
    if (failed) row.classList.add('err');

    /* --- 第一行：缩略图 + 标题（可改名） + 元信息 --- */
    const head = el('div', 'mhead');
    // 角标用通路名而非协议缩写：同视频多条通路时这才是用户需要区分的信息
    head.append(makeThumb(m, i, m.variantGroup > 1 ? m.variantKind : kindOf(m)));
    const txt = el('div', 'mtxt');

    // 标题可点击改名：改的是「下载后的文件名」，不影响识别（用 hash 关联）
    const title = el('button', 'mtitle');
    title.type = 'button';
    const curName = state.names[m.hash] || m.title || 'Untitled video';
    title.textContent = curName;
    // title 属性给完整名字：标题在 380px 弹窗里必然要截断，
    // 光截断不给提示的话用户没法确认下载的文件名（UI 评审扣分最狠的一项）。
    title.title = curName + '\n— click to rename the downloaded file';
    title.setAttribute('aria-label', 'File name: ' + curName + ' — click to change');
    title.onclick = () => {
      if (title.dataset.editing === '1') return;
      title.dataset.editing = '1';
      const input = el('input', 'mrename');
      input.type = 'text';
      input.value = curName;
      input.setAttribute('aria-label', 'New file name');
      title.replaceWith(input);
      input.focus();
      // 全选，用户直接覆盖输入
      input.select();
      const finish = (save) => {
        const v = input.value.trim();
        if (save && v) {
          state.names[m.hash] = v;
          try { chrome.storage.local.set({ cf_names: state.names }); } catch {}
          toast('Will save as: ' + v.slice(0, 40));
        }
        input.replaceWith(title);
        title.dataset.editing = '0';
        render();
      };
      input.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      };
      input.onblur = () => finish(true);
    };
    txt.append(title);

    // 同一视频的多条通路：标题、缩略图、时长全一样，只靠缩略图角标区分太弱。
    // 徽章放在 **meta 行**而不是标题后 —— .mtxt 是 column flex，而 .mtitle 是
    // display:block;width:100%，会独占一行把徽章挤掉（试过，渲染不出来）。
    // meta 行的前几段是 flex:none 永不压缩，放得稳。
    const variantTag = (m.variantGroup > 1)
      ? `${m.variantKind}${m.variantIndex ? ' ' + m.variantIndex + '/' + m.variantGroup : ''}`
      : '';

    const meta = el('div', 'mmeta');
    let hostName = '';
    try { hostName = new URL(m.initiator).hostname; } catch { hostName = S(m.initiator); }
    // 只用用户看得懂的说法：站点 · 时长 · 类型（不摆 m3u8_playlist 这类术语）
    if (variantTag) {
      // 通路徽章放最前面：这行前几段是 flex:none 永不压缩，一定放得下；
      // 放末尾会被 pruneMeta 当补充信息整段撤掉。
      const tg = el('span', 'mtag', variantTag);
      tg.title = 'Same video, different source — this is variant ' + variantTag;
      meta.append(tg, el('span', 'sep', '·'));
    }
      /* UNKNOWN_DURATION_IS_NULL：时长未知时 fmtDur 返回空串，
         这里原来是「分隔符+时长+分隔符+类型」固定拼的 ——
         时长空时会渲染成 "hostName · · Video" 双分隔符。改成按需追加。 */
      meta.append(el('span', null, hostName || 'This page'));
      const _dur = fmtDur(m.duration);
      if (_dur) meta.append(el('span', 'sep', '·'), el('span', null, _dur));
      meta.append(el('span', 'sep', '·'), el('span', null, typeLabel(m)));
    if (m.hasDrm) meta.append(el('span', 'sep', '·'), el('span', 'drm', 'Protected'));
    // 整行给一个完整 tooltip：这一行在 380px 弹窗里必然被压缩，
    // 只靠省略号用户读不全（UI 评审扣分最多的就是这块）。
    meta.title = [...meta.children].filter((c) => !c.classList.contains('sep')).map((c) => c.textContent).join(' · ');

    // 同一视频有多条通路时（实测 YouTube 会给 m3u8 + 直连两条），
    // 原版是分开列两条（content/panel.js: b=[...s.values()]，确实不合并）。
    // 但两条标题/缩略图一样，用户会以为重复出现。差异已经由行首的徽章
    // （Stream 2/2）承担了，这里只补「画质数量」这类补充信息 ——
    // 「Same video」和徽章说的是同一件事，两处都放就冗余了。
    if (m.variantGroup > 1) {
      if (m.bestHeight) {
        meta.append(el('span', 'sep', '·'), el('span', 'hi opt', `up to ${m.bestHeight}p`));
      }
      meta.append(el('span', 'sep', '·'), el('span', 'opt', `${m.qualityCount} qualities`));
    }
    // ★ 收尾清理：空片段 + 连续分隔符。
    //   variantKind / bestHeight 之类可能为空，拼出来就是
    //   「Video · · Stream 2/2 · · 14 qualities」这种双点（截图里真实出现过）。
    //   与其到处加 if 守卫，不如在这里统一去空、去重 —— 以后新增片段也不会再踩。
    for (const n of [...meta.childNodes]) {
      if (n.nodeType === 3 && !n.textContent.trim()) n.remove();
    }
    for (let i = 0; i < meta.children.length; i++) {
      const cur = meta.children[i];
      if (cur.nodeType === 3 && !cur.textContent.trim()) cur.remove();
    }
    const kids2 = [...meta.children];
    if (kids2.length && kids2[0].classList.contains('sep')) kids2[0].remove();
    for (let i = kids2.length - 1; i > 0; i--) {
      const a = meta.children[i - 1], b = meta.children[i];
      if (a && b && a.classList.contains('sep') && b.classList.contains('sep')) b.remove();
    }
    // 空间实在不够时，把最后几段补充信息整段去掉（而不是压成 "Sa…"）。
    // ★ 必须在**渲染后**做：构造 DOM 的那一刻还没 layout，
    //   meta.scrollWidth > clientWidth 对 flex 容器恒为 false（子项被 flex-shrink
    //   压缩后容器并不溢出），所以放在这里判断永远不触发 ——
    //   实测就是这么没生效，副信息被压成了「V.. · Sa… · Str…」。
    // 真正的判据是**逐段**看它自己有没有被截断（offsetWidth < scrollWidth），
    // 放到 render() 之后统一处理，见 pruneMeta()。
    // tooltip 用当前内容，保证和显示一致
    meta.title = [...meta.children].filter((c) => !c.classList.contains('sep') && !c.classList.contains('off')).map((c) => c.textContent).join(' · ');
    txt.append(meta);
    head.append(txt);
    row.append(head);
    const desktopTask = !showBusy && window.CFDesktop?.renderTask(m, state.caps);
    if (desktopTask) { row.append(desktopTask); return row; }

    /* --- 第二行：操作 / 状态 --- */
    if (showBusy) {
      // 下载中：状态行 + 进度条（结构固定，文字/宽度后续增量更新）
      // 下载中：进度条（结构固定，文字/宽度后续增量更新）
      /* CENTER_OUT_PROGRESS：状态行整个去掉 —— 速度进了条里之后，
         状态、已下载体积、剩余时间又单独占一行，同一件事说两遍。
         这些信息现在全部显示在进度条内部。 */
      const wrap = el('div', 'mprog');
      const barrow = el('div', 'mbarrow');
      const pct0 = progressOf(st);
      const bar = el('div', 'prog' + (pct0 == null ? ' unknown' : ''));
      bar.setAttribute('role', 'progressbar');
      if (pct0 != null) {
        bar.setAttribute('aria-valuenow', String(pct0));
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', '100');
      }
      bar.setAttribute('aria-label', `Downloading ${m.title || 'video'}`);
      const fill = el('i');
      setFillLeft(fill, pct0);
      bar.append(fill);
      /* SPEED_IN_BAR：速度浮在进度条内部（对齐原版做法 —— 原版有专门的
         --theme-progressbar-fg token 给条上的文字用）。
         同时把百分比也放进条里，条右侧的 .pct 保留作为无障碍读数。 */
      const spdIn = el('span', 'spd-in');
      const spdTxt = el('span', 'sv', pct0 == null && st && st.status === 'queuing' ? 'Starting…' : '—');
      const pctTxt = el('span', 'pv', pct0 != null ? pct0 + '%' : '');
      spdIn.append(spdTxt, pctTxt);
      bar.append(spdIn);
      fillBarText(spdTxt, st, pct0);   /* PCT_COMPUTE_ONCE：复用上面算好的 pct0 */
      /* 条内已经有百分比了（spd-in 的 .pv），条右侧再放一个会**显示两遍**
         （用户截图：697 KB/s · 5.39 MB · 0:58   12%   12%）。
         这里保留一个不可见的无障碍读数，视觉上只出现一次。 */
      const pctA11y = el('span', 'pct', pct0 != null ? pct0 + '%' : '…');
      pctA11y.setAttribute('aria-hidden', 'true');
      pctA11y.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)';
      barrow.append(bar, pctA11y);
      // ⏸ 暂停：发给 worker 的 pause_download（= abort + 标记暂停）。
      // 继续时用**同一个 download_id** 重发 download，worker 读到断点就接着下。
      const pauseBtn = el('button', 'mini', '⏸');
      pauseBtn.setAttribute('aria-label', 'Pause download');
      pauseBtn.title = 'Pause download';
      pauseBtn.onclick = () => {
        if (st.phase !== 1 || !st.id) return;
        // st.id 就是 download_id（取消走 abort_download 时也是用它）。
        // worker 的断点按 download_id 索引，所以「继续」必须原样重发同一份 args。
        const args = state.dlArgs[st.id];
        state.pausedByHash[m.hash] = args ? { args, dlId: st.id } : null;
        try {
          chrome.runtime.sendMessage({
            msg: { name: 'pause_download', data: { download_id: st.id } }, channel: 1,
          });
          toast(args ? 'Paused — resume when ready' : 'Paused');
        } catch { toast('Pause failed'); }
        render();
      };
      /* PAUSE_PREPARE_ARGS: startDownload stores the original args by download id before dispatch.
         The synthetic preparing row appears only after the SW returns that same id, so it can
         pause and resume with the existing OPFS checkpoint. Hide the control only if a preparing
         row has no resumable args, such as stale state restored after a panel reload. */
      if (!st.preparing || state.dlArgs[st.id]) barrow.append(pauseBtn);
      const cancel = el('button', 'mini', '✕');
      cancel.setAttribute('aria-label', 'Cancel download');
      cancel.title = 'Cancel';
      /* ★ CANCEL_DROP（用户定语义：「叉叉是为了删除列表中的视频」）：
         下载中的 ✕ 原来只取消任务、行留着显示"已取消↻"（用户看到的是"删不掉"）。
         现在与列表行 .rowx / 暂停行 ✕ 一致：取消任务 + 把这行从列表移除。 */
      cancel.onclick = () => {
        if (st.phase === 1) {
          // 先记账再发消息：abort 是异步的，回来时这条任务可能已经是终态 done，
          // 不先记就会被当成「完成」渲染。
          state.cancelled.add(st.id);
          /* PREPARE_STATE：还在"准备中"的任务被取消 → 必须同时清掉 pending 记账，
             否则 structureSig 回收 cancelled（pending 的 id 不在 state.active 里）之后，
             这一行又会按 preparing 渲染成"下载中"，用户看到"取消不掉"。 */
          try { if (state.pending) delete state.pending[String(m.hash || '')]; } catch (e) {}
          try {
            chrome.runtime.sendMessage({
              msg: { name: 'abort_download', data: { download_id: st.id } }, channel: 1,
            });
          } catch { /* 取消失败也要把行删掉（用户语义优先） */ }
        } else {
          chrome.downloads.cancel(st.id).catch(() => {});
        }
        try { state.dismissed.add(m.hash); } catch (e) {}
        releaseQuotaForHash(m.hash);
        render();
        toast('Cancelled and removed');
      };
      barrow.append(cancel);
      wrap.append(barrow);
      row.append(wrap);
    } else if (doneOk && !cancelledByUser) {
      // 已完成：只说结果 + 大小，并给一个打开文件夹
      const d = el('div', 'mdone');
      d.append(el('span', 'pill ok', 'Saved'));
      const mb = st.phase === 2 ? (st.got || st.total) : (st.fetched / 1048576);
      d.append(el('span', null, fmtMB(mb)));
      d.append(el('span', 'sp'));
      const open = el('button', 'mini', '⌸');
      open.setAttribute('aria-label', 'Show in folder'); open.title = 'Show in folder';
      open.onclick = () => {
        try { if (st.phase === 2) chrome.downloads.show(st.id); else chrome.downloads.showDefaultFolder(); }
        catch { toast('Cannot open folder'); }
      };
      d.append(open);
      row.append(d);
    } else if (pausedByUser) {
      // 已暂停：给一个「继续」。用原始 args 原样重发（同 download_id），
      // worker 读到 cf_resume_<id> 就只补没下完的块。
      const pd = state.pausedByHash[m.hash];
      const d = el('div', 'mdone');
      d.append(el('span', 'pill busy', 'Paused'));
      d.append(el('span', null, pd ? fmtMB((st && st.fetched ? st.fetched : 0) / 1048576) + ' downloaded' : ''));
      d.append(el('span', 'sp'));
      const go = el('button', 'mini', '▶');
      go.setAttribute('aria-label', 'Resume download');
      go.title = 'Resume download';
      go.onclick = () => {
        if (!pd) { render(); return; }
        delete state.pausedByHash[m.hash];
        state.cancelled.delete(pd.dlId);
        const fresh = () => {
          // 兜底：断点恢复没生效（SW 里那条任务还赖着、同一 id 被去重），
          // 就退化成「重新下载」—— 宁可从头下，也不要让按钮变成死路。
          try { chrome.runtime.sendMessage({ msg: { name: 'retry_download', data: { tab_id: m.tabId, media_hash: m.hash } }, channel: 1 }); } catch {}
          toast('Resume was unavailable. Restarting from the beginning.');
          setTimeout(() => tick(), 900);
        };
        chrome.runtime.sendMessage({
          msg: {
            name: 'do_download',
            data: { download_args: pd.args, media: m._raw, meta: m._metaRaw },
          },
          channel: 1,
        }).catch(() => { toast('Resume failed'); fresh(); });
        toast('Resuming…');
        setTimeout(() => tick(), 800);
        // 3 秒后如果这一行既没在下载也没完成，就判定恢复没生效 → 兜底
        setTimeout(() => {
          const r = document.querySelector(`#cf-v3 .mrow`);
          if (r && !/\bbusy\b/.test(r.className) && !/\bdone\b/.test(r.className)) fresh();
        }, 3000);
      };
      d.append(go);
      const drop = el('button', 'mini', '✕');
      drop.setAttribute('aria-label', 'Cancel and remove row');
      drop.title = 'Cancel and remove';
      /* ★ PAUSED_DROP（用户：「删不掉」）：原来只清本地暂停标记 → 行退回可下载状态，
         什么都没删；SW 里那条暂停任务还占着 media_hash 去重槽（再点 ↓ 被去重吞掉、
         点了没反应 —— 正是 L2695 注释记录过的坑）。现在三步：
         ① abort SW 暂停任务（先记 cancelled，防它晚到的进度被渲染成"完成"）
         ② 清本地暂停标记 ③ 按列表 × 的语义把这行从列表移除。 */
      drop.onclick = () => {
        try {
          if (pd && pd.dlId) {
            state.cancelled.add(pd.dlId);
            chrome.runtime.sendMessage({ msg: { name: 'abort_download', data: { download_id: pd.dlId } }, channel: 1 }).catch(() => {});
          }
        } catch (e) {}
        delete state.pausedByHash[m.hash];
        try { state.dismissed.add(m.hash); } catch (e) {}
        releaseQuotaForHash(m.hash);
        render();
        toast('Cancelled and removed');
      };
      d.append(drop);
      row.append(d);
    } else if (cancelledByUser) {
      // 用户主动取消 → 明确说「已取消」，并给一个重新下载
      const d = el('div', 'mdone');
      d.append(el('span', 'pill warn', 'Cancelled'));
      d.append(el('span', null, fmtMB((st.fetched || 0) / 1048576) + ' incomplete'));
      d.append(el('span', 'sp'));
      const again = el('button', 'mini', '↻');
      again.setAttribute('aria-label', 'Download again');
      again.title = 'Download again';
      again.onclick = async () => {
        // ★ 必须先让内核给这份媒体换一个**新 hash**，再开下。
        //   直接拿同一个 media_hash 重发 do_download 会被去重：SW 里那条被取消的
        //   任务永远卡在 finalizing（worker 的 Mo() 不返回，SW 的
        //   downloading.delete 永远执行不到），新任务就被并到它上面，
        //   结果是「点了没反应、行还显示已取消」—— 用户实测反馈过。
        //   内核的 retry_download 正是干这个的：
        //     let s=`media_hash_${crypto.randomUUID()}`;
        //     …media.set(s, {...d, cache:"reload", hash:s})
        state.cancelled.delete(st.id);
        /* ★ PREPARE_FAIL：重试时必须一起清掉失败记账，否则刚点完又渲染成失败 */
        try { if (state.prepFail) delete state.prepFail[String(m.hash || '')]; } catch (e) {}
        try {
          await chrome.runtime.sendMessage({
            msg: { name: 'retry_download', data: { tab_id: m.tabId, media_hash: m.hash } },
            channel: 1,
          });
        } catch {}
        // 等新 hash 那份被 discovery 层写进来，再抓它开下
        await new Promise((r) => setTimeout(r, 900));
        await tick();
        const fresh = state.media.find((x) => x.hash !== m.hash && S(x.title) === S(m.title));
        if (!fresh) { render(); return; }
        const idx = Number.isFinite(state.qiFor[m.hash]) ? state.qiFor[m.hash] : 0;
        const p = fresh.playlist[Math.min(idx, fresh.playlist.length - 1)];
        if (p) onDownloadRow(fresh, p, again, row);
        else render();
      };
      d.append(again);
      row.append(d);
    } else if (failed) {
      const d = el('div', 'mdone');
      d.append(el('span', 'pill err', 'Failed'));
      d.append(el('span', null, st.error ? S(st.error).slice(0, 40)
        : st.stuck ? ('Could not save file · stalled for ' + st.stuck + 's. Check the filename and available disk space.')
        : 'Download failed'));
      d.append(el('span', 'sp'));
      const again = el('button', 'mini', '↻');
      again.setAttribute('aria-label', 'Try again'); again.title = 'Try again';
      /* ★ PREPARE_FAIL_MSG：准备阶段失败时**没有** chrome.downloads 条目 ——
         st.id 是 SW 的任务 id（download_<uuid>），chrome.downloads.resume(st.id) 静默失败，
         按钮等于死的（点了没反应）。phase1 改走 retry_download：内核给这份媒体换新 hash 再开下；
         同时清掉失败记账，否则刚点完又渲染回失败。 */
      again.onclick = () => {
        if (st.phase === 2) { chrome.downloads.resume(st.id).catch(() => {}); toast('Trying again…'); return; }
        (async () => {
          try { if (state.prepFail) delete state.prepFail[String(m.hash || '')]; } catch (e) {}
          try { await chrome.runtime.sendMessage({ msg: { name: 'retry_download', data: { tab_id: m.tabId, media_hash: m.hash } }, channel: 1 }); } catch (e) {}
          toast('Retrying…');
          await new Promise((r) => setTimeout(r, 900));
          await tick();
        })();
      };
      d.append(again);
      row.append(d);
    } else {
      // 未下载：清晰度下拉 + 下载按钮（就地）
      const act = el('div', 'mact');
      if (!m.playlist.length) {
        // 拿不到可选清晰度时**不要**摆一个空下拉框（用户只会困惑）。
        // 实测：扩展发现媒体时先建 media 对象、playlist 是异步补上的，
        // 刚打开面板的头几秒确实为空。所以这里说明「还在读」而不是「没有」，
        // 避免误导用户；tick 会在 playlist 补齐后自动换成下拉框。
        /* QUALITY_READ_TIMEOUT：playlist 为空时先说明「还在读」，
           但**不能无限期**这么说 —— 实测有媒体永远补不上 playlist，
           用户就对着「Reading quality options…」干等，既没下拉也没下载键。
           按 hash 记住首次空的时间，超过 8 秒改成明确的失败提示。 */
        const _emptySince = (state.__qEmptyAt || (state.__qEmptyAt = {}));
        const _t0 = _emptySince[m.hash] || (_emptySince[m.hash] = Date.now());
        const _waited = Date.now() - _t0;
        if (_waited < 8000) {
          act.append(el('span', 'mnote', 'Reading quality options…'));
        } else {
          /* 超时：明确说清拿不到档位，并给出可操作建议 */
          act.append(el('span', 'mnote', 'No downloadable stream found for this item'));
        }
      } else {
        if (state.__qEmptyAt) delete state.__qEmptyAt[m.hash];   // QUALITY_READ_TIMEOUT：读到了就清计时
        const sel = el('select', 'qsel');
        sel.setAttribute('aria-label', 'Quality for ' + (m.title || 'video'));
        const def = defaultQualityIndex(m.playlist);
        /* A resolution can have several real streams (same 540p, different
           size/bitrate). Keep the selected stream stable across renders; the
           old key matched the first entry with the same resolution and could
           silently switch the user's choice before the click. */
        const qualityKey = p => {
          const rawUrl = typeof p.video === 'string' ? p.video
            : (p.video && typeof p.video === 'object' ? (p.video.url || p.video.avc_url || '') : '');
          let source = '';
          try { const u = new URL(rawUrl); source = u.origin + u.pathname; } catch { source = String(rawUrl || '').split('?')[0]; }
          return [p.demuxer || '', p.h || 0, p.w || 0, !!p.audioOnly, p.label || '',
            Number(p.contentLength) || 0, Number(p.audioSize) || 0, Number(p.bw) || 0, source].join('|');
        };
        const qualityChoices = state.qualityChoices || (state.qualityChoices = {});
        let cur = state.qiFor[m.hash];
        if (qualityChoices[m.hash]) { const found = m.playlist.findIndex(p => qualityKey(p) === qualityChoices[m.hash]); if (found >= 0) cur = found; }
        // 兜底：历史值可能是 NaN / 越界（曾经把 "NaN" 写进 select.value 导致永久空白）
        if (!Number.isFinite(cur) || cur < 0 || cur >= m.playlist.length) cur = def;
        if (!Number.isFinite(cur) || cur < 0 || cur >= m.playlist.length) cur = 0;
        // 档位过多时按分辨率归并，避免下拉长到占满屏幕
        const shown = listForSelect(m.playlist, m, state.expandAll[m.hash]);
        const hidden = m.playlist.length - shown.length;
        shown.forEach(({ p, i }) => {
          const mb = combinedSizeMB(p, m);   // ★ [cf-q4] 含音轨
          /* ★ [cf-q1] 体积拿不到时显示码率。
             否则同分辨率的不同码率流在标签上长得一模一样（抖音即如此），
             用户只能靠盲猜。有码率至少能区分「同样 1080p，哪个更清」。 */
          const bwNow = Number(p.bw) || 0;
          const sizeText = mb > 0 ? fmtMB(mb) : (bwNow > 0 ? (bwNow / 1e6).toFixed(1) + " Mbps" : "");
          // ★ 有分辨率时**不再输出档位词**：1080p 已经隐含「Full HD」，
          //   而它在 380px 弹窗里必然被截掉（实测下拉显示
          //   「MP4 · 1080p · 561 MB …」，尾部那个「…」就是被牺牲的 Full HD）。
          //   只有在**没有**分辨率时（YouTube 常常只给码率）才需要档位词兜底。
          const hasRes = !!qualityLabel(p);
          const sub = hasRes ? '' : qualitySub(p);
          const opt = el('option', null,
            // 体积排在档位词前面：即使要截，被丢掉的也应该是可推导的冗余词，
            // 而不是用户最想看的「561 MB」。
            [formatOf(p), qualityLabel(p), sizeText, sub]
              .filter(Boolean).join('  ·  '));
          opt.__cfEntry = p;
          opt.value = String(i);
          sel.append(opt);
        });
        if (hidden > 0) {
          // 占位项做成**可点**的：点了就展开全部档位。
          // 之前用 disabled，用户看到「还有 32 档」却点不了，体验上等于死路。
          const note = el('option', null, `+${hidden} more…  (click to show all)`);
          note.value = '__all__';
          sel.append(note);
        }
        // 确保当前选中项在展示列表里
        if (!shown.some((x) => x.i === cur)) {
          const p = m.playlist[cur];
          if (p) {
            const opt = el('option', null,
              [formatOf(p), qualityLabel(p), qualitySub(p),
               combinedSizeMB(p, m) > 0 ? fmtMB(combinedSizeMB(p, m)) : ''].filter(Boolean).join('  ·  '));
            opt.__cfEntry = p;
            opt.value = String(cur);
            sel.append(opt);
          }
        }
        sel.value = String(cur);
        state.qiFor[m.hash] = cur;
        // 下拉框本身也会被压窄到截断，给一个完整的当前档位说明做 tooltip
        const syncSelTitle = () => {
          const o = sel.options[sel.selectedIndex];
          if (o) sel.title = o.textContent;
        };
        syncSelTitle();
        /* ★ 下载按钮上的「格式 · 清晰度」必须跟着下拉一起变。
             原来 onchange 只写 state.qiFor，按钮文字停在 render 那一刻的值，
             于是出现「左边 WebM · 480p / 右边 ↓ MP4 · 720p」这种自相矛盾
             （用户截图报的就是这个）。这里就地改 textContent，
             不用 render() —— 整表重绘会闪一下、还会把刚展开的下拉收回去。 */
        const syncDlLabel = () => {
          if (m.hasDrm) return;
          const p = sel.selectedOptions[0]?.__cfEntry || m.playlist[Math.min(state.qiFor[m.hash] || 0, m.playlist.length - 1)];
          /* DL_LABEL_DEDUP：格式只在下拉里出现一次，按钮只写动作 */
          if (p) { dl.dataset.dlLabel = formatOf(p) + ' · ' + qualityLabel(p); dl.textContent = window.CFDesktop?.label(m, p, state.caps) || '↓ Download'; dl.title = 'Download ' + dl.dataset.dlLabel; }
        };
        sel.onchange = () => {
          if (sel.value === '__all__') {
            // 展开全部档位：标记后重绘，这次不再精简
            state.expandAll[m.hash] = true;
            render();
            toast('Showing all ' + m.playlist.length + ' qualities');
            return;
          }
          const v = Number(sel.value);
          if (Number.isFinite(v)) { state.qiFor[m.hash] = v; const selected = sel.selectedOptions[0]?.__cfEntry; if (selected) qualityChoices[m.hash] = qualityKey(selected); syncDlLabel(); syncSelTitle(); }
        };
        act.append(sel);

        const dl = el('button', 'primary');
        if (m.hasDrm) {
          dl.textContent = '🔒 Protected';
          dl.disabled = true;
        } else {
          // 按钮上也带格式：MP4 / WebM / MKV 一眼可辨（用户要求显示下载格式）
          const curP = m.playlist[Math.min(state.qiFor[m.hash] || 0, m.playlist.length - 1)];
          /* ★ [cf-q3] 必须存一份 dlLabel：死按钮复位时要靠它把文字还原，
             否则还原成兜底的 "↓ Download"，格式信息就丢了。 */
          /* DL_LABEL_DEDUP：同上，按钮只写动作，格式进 title */
          dl.dataset.dlLabel = formatOf(curP) + ' · ' + qualityLabel(curP);
          dl.textContent = window.CFDesktop?.label(m, curP, state.caps) || '↓ Download'; dl.title = 'Download ' + dl.dataset.dlLabel;
        }
        dl.onclick = () => {
          const idx = Number.isFinite(state.qiFor[m.hash]) ? state.qiFor[m.hash] : 0;
          const p = sel.selectedOptions[0]?.__cfEntry || m.playlist[Math.min(idx, m.playlist.length - 1)];
          onDownloadRow(m, p, dl, row);
        };
        act.append(dl);
        /* ★ ROW_DISMISS（用户要求）：每行一个 ×，放在**行的右上角**（绝对定位），
           只从列表移除，不动下载记录/已下文件。 */
        const _dis = el('button', 'rowx', '×');
        _dis.setAttribute('aria-label', 'Remove from list');
        _dis.title = 'Remove from list';
        /* ★ ROWX_IMMEDIATE（用户：「列表中点右上角叉叉删不掉」。实测复现：真实点击
           焦点到位、elementFromPoint=自身、无异常，3s 后行仍在；程序化 .click() 却有效）。
           根因两层：① 原 handler 只 add+render —— render 读的 state.media 还没过滤，
           行原地不动，要等下个 tick（≤1s）才消失（观感=没删掉）；
           ② 下载进度会高频 kick tick，mousedown→mouseup 之间整行被重建 → 两段落点不同
           → click 事件不派发 → handler 根本不执行。
           修：pointerdown 即刻执行（每手势都触发，不受重建打断；集合 add 幂等）
           ＋ 点完立刻把行从 state.media 摘掉 → 行当场消失。 */
        const _disRemove = () => {
          try {
            state.dismissed.add(m.hash);
            if (Array.isArray(state.media)) state.media = state.media.filter((x) => x.hash !== m.hash);
            render();
          } catch (e) {}
        };
        _dis.addEventListener('pointerdown', _disRemove);
        _dis.onclick = _disRemove;
        row.append(_dis);
        /* ★ 字幕 CC（③ 内容门控 + 多格式导出）：
             · 只有 hasContent（正文真能取到）才渲染 —— 没字幕就隐藏，不给"点了没用"的按钮；
             · 点开在行下方插入「字幕条」：语言 × 格式(SRT/WebVTT/TXT) × Download，再点收起；
             · Reddit = 规则 subsFrom 已带正文；YouTube = 签名 baseUrl（页内→面板两条通路）。 */
        const _subs = (m._site && Array.isArray(m._site.subs) && m._site.subs.length) ? m._site.subs
          /* ★ SUBS_GATE_BY_TRACKS（用户：「视频是显示有字幕的」）：
             门控从"正文可取"改为"**有字幕轨**" —— 视频有字幕就出格式条；
             正文取不到时，点 Download 会明确提示（不再因此藏掉整条 UI）。 */
          : (m.isYoutube && state.subs && state.subs.tracks && state.subs.tracks.length
            ? state.subs.tracks.map((t) => ({ lang: t.lang, kind: t.kind, url: t.url, _yt: true,
                label: t.name || t.label || t.lang }))   /* 显示"日语/English"这类名字，而不是 ja/en 代码 */
            : null);
        try { globalThis.__cfSubsGate = { isYoutube: !!m.isYoutube, subs: _subs ? _subs.length : 0, hasSubs: !!_subs }; } catch (e) {}
        if (_subs && _subs.length) {
          /* ★ SUBS_BAR_INLINE（用户要求）：**有字幕就把 [语言][格式][Download] 放到下一行**，
             不再需要先点 CC。门控不变 —— 正文取不到（hasContent=false）就不显示，绝不给死按钮。 */
          try { row.__cfSubBar = buildSubBar(m, _subs); try { globalThis.__cfSubsGate.built = true; } catch (e2) {} } catch (e) { try { globalThis.__cfSubsGate.err = String(e && e.message || e).slice(0, 90); } catch (e3) {} }
        }

        // ★ 线程按钮按用户要求隐藏（2026-10：「默认用2线程下载，不显示线程按钮」）。
        //   并发仍走 cf_yt_par（默认2，loadYtPar 落盘；设置页可改 1–16），parStrip 实现保留备查。
      }
      row.append(act);
    }
    return row;
  }

  /* 下载并发选择：只在 YouTube 出现，且**与清晰度/下载按钮同排**（.mact 里）。
     迭代记录：
       v1 工具栏 ⚡ 图标      → 挤在全局动作里，和「历史/清空」混为一谈
       v2 视频行下方独立一条  → 380px 弹窗里把卡片撑高，第三行纯粹浪费纵向空间
       v3（当前）并入 .mact  → 一行放下，高度回到 v1 之前
     放进 .act 而不是 row 的额外好处：下载中/完成/失败时 .act 整个被替换成
     进度条或状态文案，并发控件自动消失，不用再单独判 busy。 */
  /* 并发档位文案。
     只保留一个控件（图标 + 下拉），不再额外摆一个「并发 / Parallel」文本标签 ——
     原来「Parallel」是纯文本、紧挨着胶囊样式的下拉，形态不一致，而且和下拉里的
     数字表达的是同一件事，看着像两个可改的地方（UI 评分扣分点）。
     含义交给 title / aria-label 说明。

     ★ 2026-10-31：原来的中英双分支删掉了。语言下拉已随「全英文」改造移除，
       `state.lang` 再没有任何地方会设置成 'zh'，那个分支是**永远走不到的死代码**。
       现在整个扩展统一英文，这里直接写死英文文案。 */
  const PAR_COPY = {
    opts: [[1, '1×'], [2, '2×'], [4, '4×'], [8, '8×']],
    /* PAR_TIP_FIXED：旧文案写「8 = fastest」—— 实测是错的。最新实测（同视频、每档单独浏览器）：2 路最快（中位 19.1MB/s），1 路 11.4、4 路 9.2、8 路 11.0（后两者被 CDN 限流）。 */
    tip: 'Parallel connections (2 is usually fastest: measured 19 MB/s vs 11 at 1 and 9 at 4). More is often NOT faster — the CDN rate-limits aggressive clients. Try 1 on sites that return HTTP 403.',
    aria: 'Parallel connections — ',
  };
  /* ---------------- 字幕导出（用户要求：点按钮后可选不同格式）---------------- */
  /* WebVTT → SRT：跳过 NOTE/STYLE 头块，时间轴 '.'→','，去 cue settings 与内联标签，重编序号 */
  function vttToSrt(vtt) {
    const out = [];
    let i = 0;
    for (const b of String(vtt).replace(/\r\n?/g, '\n').split(/\n\n+/)) {
      const lines = b.split('\n').filter((l) => l.trim() !== '');
      if (!lines.length) continue;
      const ti = lines.findIndex((l) => l.includes('-->'));
      if (ti < 0) continue;
      const tm = lines[ti].match(/(\d{1,2}:\d{2}:\d{2})\.(\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2})\.(\d{3})/);
      if (!tm) continue;
      const time = tm[1] + ',' + tm[2] + ' --> ' + tm[3] + ',' + tm[4];
      const body = lines.slice(ti + 1).map((l) => l.replace(/<[^>]+>/g, '')).filter((l) => l.trim() !== '');
      if (!body.length) continue;
      out.push(String(++i), time, ...body, '');
    }
    return out.join('\n');
  }
  /* WebVTT → 纯文本：只要字幕正文（去时间轴/序号/标签） */
  function vttToTxt(vtt) {
    const out = [];
    for (const b of String(vtt).replace(/\r\n?/g, '\n').split(/\n\n+/)) {
      const lines = b.split('\n');
      const ti = lines.findIndex((l) => l.includes('-->'));
      if (ti < 0) continue;
      for (const l of lines.slice(ti + 1)) {
        const t = l.replace(/<[^>]+>/g, '').trim();
        if (t) out.push(t);
      }
    }
    return out.join('\n');
  }
  try { globalThis.__cfVtt = { toSrt: vttToSrt, toTxt: vttToTxt }; } catch (e) {}

  /* 取字幕正文（两条通路）：Reddit 已带正文；YouTube 先页内、再面板上下文（免 CORS、带 cookie） */
  async function resolveSubText(tr) {
    if (tr.text) return tr.text;
    let note = '';
    /* ★ 三路取正文（点 Download 时才跑；实测直连在部分会话是 200 空体）：
         ① 页面钩子缓存 / 播放器用过的 URL / 关-开 CC 逼播放器重拉（都在页内一次做完）
         ② 面板上下文直连（免 CORS、带 cookie）
         ③ 页内直连我们自己的 baseUrl */
    if (tr._yt && state.subs && state.subs.tabId) {
      try {
        const _r0p = chrome.scripting.executeScript({
          target: { tabId: state.subs.tabId }, world: 'MAIN', args: [tr.url || ''],
          func: async (myUrl) => {
            const out = { text: '', via: '', tried: [] };
            /* ★ 硬超时（实测卡死根因：fetch 没超时 → 点下载后永远没下文）。
               任何一步都不许无限等待，保证按钮最终一定有结果。 */
            const T = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(() => res(null), ms))]);
            const perfUrls = () => {
              try { return performance.getEntriesByType('resource').map((e) => e.name).filter((u) => /\/api\/timedtext/.test(u)); } catch (e) { return []; }
            };
            const tryFetch = async (u, via) => {
              try {
                const r = await T(fetch(u, { credentials: 'include', cache: 'no-store' }), 3000);
                if (!r) { out.tried.push(via + ':TIMEOUT'); return false; }
                const t = await T(r.text(), 3000);
                if (t == null) { out.tried.push(via + ':BODY-TIMEOUT'); return false; }
                out.tried.push(via + ':' + r.status + '/' + ((t && t.length) || 0));
                if (t && t.length) { out.text = t; out.via = via; return true; }
              } catch (e) { out.tried.push(via + ':ERR'); }
              return false;
            };
            /* ★ 第一路：innertube get_transcript（实测 timedtext 在真实环境也是 200 空体，
               所以改走现代接口 —— 一次 POST，params 与 context 都取自页面自己）。 */
            try {
              const cfg = (window.ytcfg && window.ytcfg.get) ? window.ytcfg.get('INNERTUBE_CONTEXT') : null;
              const key = (window.ytcfg && window.ytcfg.get) ? (window.ytcfg.get('INNERTUBE_API_KEY') || '') : '';
              let params = '';
              try {
                const mm = JSON.stringify(window.ytInitialData || {}).match(/"getTranscriptEndpoint":\{"params":"([^"]+)"/);
                params = mm ? mm[1] : '';
              } catch (e) {}
              if (cfg && params) {
                const r = await T(fetch('/youtubei/v1/get_transcript?prettyPrint=false' + (key ? '&key=' + key : ''), {
                  method: 'POST', credentials: 'include',
                  headers: {
                    'Content-Type': 'application/json',
                    'X-Youtube-Client-Name': String((cfg.client && cfg.client.clientName) || 1),
                    'X-Youtube-Client-Version': String((cfg.client && cfg.client.clientVersion) || ''),
                  },
                  body: JSON.stringify({ context: cfg, params }),
                }), 6000);
                if (r && r.ok) {
                  const j = await T(r.json(), 5000);
                  let cues = [];
                  try {
                    cues = j.actions[0].updateEngagementPanelAction.content.transcriptRenderer
                      .body.transcriptBodyRenderer.cueGroups
                      .map((g) => g.transcriptCueGroupRenderer.cues[0].transcriptCueRenderer);
                  } catch (e) { cues = []; }
                  if (cues && cues.length) {
                    const fmtT = (ms) => {
                      const t = Math.max(0, Math.round(Number(ms) || 0));
                      const h = String(Math.floor(t / 3600000)).padStart(2, '0');
                      const m2 = String(Math.floor((t % 3600000) / 60000)).padStart(2, '0');
                      const s2 = String(Math.floor((t % 60000) / 1000)).padStart(2, '0');
                      const ms2 = String(t % 1000).padStart(3, '0');
                      return h + ':' + m2 + ':' + s2 + '.' + ms2;
                    };
                    const lines = ['WEBVTT', ''];
                    for (const c of cues) {
                      const st = Number(c.startOffsetMs) || 0;
                      const du = Number(c.durationMs) || 0;
                      lines.push(fmtT(st) + ' --> ' + fmtT(st + du));
                      lines.push(String(c.simpleText || '').replace(/\s*\n\s*/g, ' '));
                      lines.push('');
                    }
                    out.text = lines.join('\n');
                    out.via = 'innertube';
                    out.tried.push('innertube:ok/' + out.text.length);
                    return out;
                  }
                  out.tried.push('innertube:200/no-cues/p' + params.length);
                } else {
                  out.tried.push('innertube:' + (r ? r.status : 'TIMEOUT') + '/p' + params.length + (key ? '/k' + key.length : '/nokey'));
                }
              } else {
                out.tried.push('innertube:no-params' + (cfg ? '' : '/no-cfg'));
              }
            } catch (e) { out.tried.push('innertube:ERR'); }
            try { if (window.__cfCaptionText) { out.text = window.__cfCaptionText; out.via = 'cache'; return out; } } catch (e) {}
            try { const m = window.__cfCapHook && window.__cfCapHook.map; if (m) { const t = Object.keys(m).map((k) => m[k]).find((x) => x && x.length); if (t) { out.text = t; out.via = 'hook'; return out; } } } catch (e) {}
            for (const u of perfUrls().slice(-2)) { if (await tryFetch(u, 'player-url')) return out; }
            const btn = document.querySelector('.ytp-subtitles-button');
            const wasOn = !!(btn && btn.getAttribute('aria-pressed') === 'true');
            if (btn) {
              try { if (wasOn) { btn.click(); await new Promise((r) => setTimeout(r, 350)); } btn.click(); } catch (e) {}
              for (let i = 0; i < 25 && !out.text; i++) {
                await new Promise((r) => setTimeout(r, 200));
                try { const m = window.__cfCapHook && window.__cfCapHook.map; const t = m && Object.keys(m).map((k) => m[k]).find((x) => x && x.length); if (t) { out.text = t; out.via = 'cc-refetch'; break; } } catch (e) {}
              }
              if (!wasOn) { try { btn.click(); } catch (e) {} }
            }
            if (myUrl) await tryFetch(myUrl, 'own-url');
            return out;
          },
        });
        const r0 = await Promise.race([_r0p, new Promise((res) => setTimeout(() => res(null), 20000))]);
        const o0 = (r0 && r0[0] && r0[0].result) || null;
        if (!r0) note = 'page:TIMEOUT';
        if (o0 && o0.text && o0.text.length) {
          try { state.subs.tracks[0].text = o0.text; } catch (e) {}
          return o0.text;
        }
        if (o0 && o0.tried && o0.tried.length) note = o0.tried.join(' / ');
      } catch (e) { note = 'page:ERR'; }
    }
    /* 面板上下文直连（host_permissions <all_urls> 免 CORS、带 cookie） */
    if (tr.url) {
      try {
        const r2 = await Promise.race([fetch(tr.url, { credentials: 'include', cache: 'no-store' }),
          new Promise((res) => setTimeout(() => res(null), 6000))]);
        if (!r2) { note += (note ? ' / ' : '') + 'panel:TIMEOUT'; throw new Error('no-content (' + note + ')'); }
        const t2 = await Promise.race([r2.text(), new Promise((res) => setTimeout(() => res(null), 4000))]) || '';
        if (t2 && t2.length) return t2;
        note += (note ? ' / ' : '') + 'panel:' + r2.status;
      } catch (e) { note += (note ? ' / ' : '') + 'panel:ERR'; }
    }
    throw new Error('no-content (' + (note || 'empty') + ')');
  }

  /* 字幕条：[语言] [格式 SRT/WebVTT/TXT] [Download] —— CC 点开后插到行下方 */
  function buildSubBar(m, subs) {
    const bar = el('div', 'subbar');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Subtitle export');
    /* 左侧小图标：一眼看出这条是"字幕"（用现有 sub 图标，不新增资源） */
    const ico = el('span', 'sb-ico');
    ico.appendChild(icon('sub'));
    ico.setAttribute('aria-hidden', 'true');
    const lang = el('select', 'sb-sel');
    lang.setAttribute('aria-label', 'Subtitle language');
    subs.forEach((s, i) => {
      const o = el('option', null, s.label || s.lang || ('Track ' + (i + 1)));
      o.value = String(i);
      lang.append(o);
    });
    const fmt = el('select', 'sb-sel');
    fmt.setAttribute('aria-label', 'Subtitle format');
    for (const [v, t] of [['srt', 'SRT'], ['vtt', 'WebVTT'], ['txt', 'TXT']]) {
      const o = el('option', null, t);
      o.value = v;
      fmt.append(o);
    }
    fmt.value = 'srt';
    const btn = el('button', 'sb-dl', 'Download');
    btn.onclick = async () => {
      const tr = subs[Number(lang.value)] || subs[0];
      const f = fmt.value;
      const prev = btn.textContent;
      btn.textContent = '…'; btn.disabled = true;
      try {
        const raw = await resolveSubText(tr);
        const body = f === 'srt' ? vttToSrt(raw) : f === 'txt' ? vttToTxt(raw) : raw;
        const base = (S(m.title) || 'youtube_' + ((state.subs && state.subs.id) || '') || 'subtitle')
          .replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'subtitle';
        const fn = base + ' [' + (tr.lang || 'en') + (tr.kind === 'asr' ? '-auto' : '') + '].' + f;
        const bu = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }));
        chrome.downloads.download({ url: bu, filename: fn, saveAs: false }, () => {
          setTimeout(() => { try { URL.revokeObjectURL(bu); } catch (e) {} }, 60000);
          if (chrome.runtime.lastError) toast('Subtitle failed: ' + (chrome.runtime.lastError.message || ''), 6000);
          else toast('Subtitle saved: ' + fn, 6000);
        });
      } catch (e) {
        toast('No subtitle content (' + String(e && e.message || e).slice(0, 70) + ')', 6000);
      } finally { btn.textContent = prev; btn.disabled = false; }
    };
    bar.append(ico, lang, fmt, btn);
    return bar;
  }
  try { globalThis.__cfSubBar = buildSubBar; } catch (e) {}   /* 测试钩子（仅调试用） */

  function parStrip(m) {
    const C = PAR_COPY;
    const box = el('div', 'mpar');
    box.title = C.tip;

    const lb = el('span', 'lb');
    lb.appendChild(icon('par'));   // SVG 图形，不再用 ⇉ 字符（字形不表达并发语义）
    lb.title = C.tip;
    box.append(lb);

    const sel = el('select', 'parsel');
    sel.setAttribute('aria-label', C.aria + (m.title || 'video'));
    for (const [v, t] of C.opts) {
      const o = el('option', null, t);
      o.value = String(v);
      sel.append(o);
    }
    sel.value = String(C.opts.some(([v]) => v === state.ytPar) ? state.ytPar : 4);
    sel.title = C.tip;
    sel.onchange = () => {
      const v = Number(sel.value);
      if (!Number.isFinite(v)) return;
      state.ytPar = v;
      chrome.storage.local.set({ cf_yt_par: v })
        .then(() => toast(`已设为 ${v} 路 — 重载扩展后生效`))
        .catch(() => toast('Could not save file'));
      // 其它行的下拉跟着变，保持一致（同一份全局设置）
      for (const o of document.querySelectorAll('#cf-v3 .parsel')) if (o !== sel) o.value = sel.value;
    };
    box.append(sel);
    return box;
  }

  /* ---------------- 阶段① 行（保留给独立队列视图的兼容实现） ---------------- */
  function activeRow(it, i) {
    const row = el('div', 'item');
    row.setAttribute('role', 'listitem');
    const st = it.status || 'queuing';
    const isDl = st === 'downloading';
    // percent 归一化：兼容 0–100 与 0–1 两种量纲
    let pct = null;
    if (isDl && typeof it.percent === 'number') {
      pct = it.percent <= 1 ? Math.round(it.percent * 100) : Math.round(it.percent);
      pct = Math.max(0, Math.min(100, pct));
    }

    const th = el('div', 'thumb t' + ((i % 4) + 1));
    th.append(el('span', 'k', st === 'finalizing' ? 'MUX' : 'DL'));

    const txt = el('div', 'txt');
    txt.append(el('div', 't', it.title));
    const s = el('div', 's');
    // 速度：用 fetched_bytes_count 的增量算
    let mbps = 0;
    if (isDl && it.fetched > 0) {
      const k = 'act' + it.id;
      const now = performance.now();
      let rec = spd.get(k);
      if (!rec) { rec = { lastBytes: it.fetched, lastT: now, mbps: 0 }; spd.set(k, rec); }
      else {
        const dt = (now - rec.lastT) / 1000;
        if (dt >= 0.5) {
          const inst = (it.fetched - rec.lastBytes) / 1048576 / dt;
          rec.mbps = rec.mbps ? rec.mbps * 0.6 + inst * 0.4 : inst;
          if (rec.mbps < 0) rec.mbps = 0;
          rec.lastBytes = it.fetched; rec.lastT = now;
        }
      }
      mbps = rec.mbps;
    }
    s.append(el('span', null, STATUS_TEXT[st] || st));
    if (it.fetched > 0) {
      s.append(el('span', 'sep', '·'), el('span', null, fmtMB(it.fetched / 1048576) + ' fetched'));
    }
    if (mbps > 0) {
      s.append(el('span', 'sep', '·'), el('span', 'spd', fmtSpeed(mbps)));
      if (pct != null && pct > 0 && pct < 100) {
        // 用「已抓字节 / 百分比」反推总量再算剩余时间
        const totalMB = (it.fetched / 1048576) / (pct / 100);
        const eta = (totalMB - it.fetched / 1048576) / mbps;
        const e = fmtETA(eta, isNarrow());
        if (e) s.append(el('span', 'sep', '·'), el('span', 'eta', e));
      }
    }
    txt.append(s);

    // 进度行：能算百分比就真实进度，否则不确定进度条
    const pr = el('div', 'progrow');
    const bar = el('div', 'prog' + (pct == null ? ' indet' : ''));
    bar.setAttribute('role', 'progressbar');
    if (pct != null) {
      bar.setAttribute('aria-valuenow', String(pct));
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
    }
    bar.setAttribute('aria-label', it.title + ' — ' + (STATUS_TEXT[st] || st));
    const f = el('i'); f.style.width = pct != null ? pct + '%' : '32%'; bar.append(f);
    pr.append(bar, el('span', 'pct', pct != null ? pct + '%' : '…'));
    txt.append(pr);

    const acts = el('div', 'acts');
    const b = el('button', 'mini', '✕');
    b.setAttribute('aria-label', 'Cancel download of ' + it.title); b.title = 'Cancel';
    b.onclick = () => {
      try {
        chrome.runtime.sendMessage({
          msg: { name: 'abort_download', data: { download_id: it.id } }, channel: 1,
        });
        toast('Cancelling…');
      } catch { toast('Cancel failed'); }
    };
    acts.append(b);
    row.append(th, txt, acts);
    return row;
  }

  function downloadRow(it, i) {
    const row = el('div', 'item');
    row.setAttribute('role', 'listitem');
    const now = performance.now();
    const pct = it.total > 0 ? Math.min(100, Math.round(it.got / it.total * 100))
      : (it.state === 'complete' ? 100 : 0);
    const tone = (i % 4) + 1;

    const th = el('div', 'thumb t' + tone);
    th.append(el('span', 'k', it.state === 'complete' ? 'DONE'
      : it.state === 'interrupted' ? 'FAIL' : 'DL'));

    const txt = el('div', 'txt');
    txt.append(el('div', 't', it.name));
    const s = el('div', 's');
    if (it.state === 'in_progress') {
      const mbps = sampleSpeed(it, now);
      const eta = mbps > 0 && it.total > 0 ? (it.total - it.got) / mbps : Infinity;
      s.append(el('span', null, `${fmtMB(it.got)} / ${it.total > 0 ? fmtMB(it.total) : '…'}`));
      if (mbps > 0) {
        s.append(el('span', 'sep', '·'), el('span', 'spd', fmtSpeed(mbps)));
      }
      const e = fmtETA(eta, isNarrow());
      if (e) s.append(el('span', 'sep', '·'), el('span', 'eta', e));
    } else if (it.state === 'interrupted') {
      s.append(el('span', null, it.error ? String(it.error).slice(0, 28) : 'Interrupted'));
    } else {
      s.append(el('span', null, `${fmtMB(it.got || it.total)} · saved`));
    }
    txt.append(s);

    const pr = el('div', 'progrow');
    const bar = el('div', 'prog' + (it.state === 'complete' ? ' done'
      : it.state === 'interrupted' ? ' err' : ''));
    if (it.state === 'in_progress' && it.total === 0) bar.classList.add('indet');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuenow', String(pct));
    bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-label', it.name + ' progress');
    const f = el('i'); f.style.width = pct + '%'; bar.append(f);
    pr.append(bar, el('span', 'pct', it.total > 0 || it.state !== 'in_progress' ? pct + '%' : '…'));
    txt.append(pr);

    const acts = el('div', 'acts');
    if (it.state === 'in_progress') {
      const b = el('button', 'mini', '✕');
      b.setAttribute('aria-label', 'Cancel download of ' + it.name); b.title = 'Cancel';
      b.onclick = () => {
        chrome.downloads.cancel(it.id).catch(() => {});
        toast('Cancelling…');
      };
      acts.append(b);
    } else if (it.state === 'interrupted') {
      acts.append(el('span', 'pill err', 'Failed'));
      const b = el('button', 'mini', '↻');
      b.setAttribute('aria-label', 'Retry download of ' + it.name); b.title = 'Retry';
      b.onclick = () => {
        chrome.downloads.resume(it.id).catch(() => {});
        toast('Retrying…');
      };
      acts.append(b);
    } else {
      acts.append(el('span', 'pill ok', 'Done'));
      const b = el('button', 'mini', '📂');
      b.setAttribute('aria-label', 'Show ' + it.name + ' in folder');
      b.title = 'Show in folder';
      b.onclick = () => { try { chrome.downloads.show(it.id); } catch { toast('Cannot show'); } };
      acts.append(b);
    }
    row.append(th, txt, acts);
    return row;
  }

  const estimate = (m, cur) => {
    // 无 contentLength 时用码率估算：bytes = (bps / 8) * 秒
    // 注意 bw 本身就是 bit/s，不要再乘 1e6（初版乘了，算出 5215 GB 的荒谬值）
    const bw = Number(cur.bw) || 0, dur = Number(m.duration) || 0;
    return bw > 0 && dur > 0 ? (bw / 8) * dur : 0;
  };

  /* ---------------- 批量下载（Batch）----------------
     调研缺口②「播放列表/批量」的 v1：
       · 分P 页一键全下（site.parts，B站 videoData.pages）
       · 或粘贴多条 URL —— 每条：后台开 tab → 轮询 siteFormats → onDownloadRow → 关 tab
     ★ 行 hash 必须按 URL 唯一（渲染分支 'site:'+site.site 是固定值，
       批量同站多条会被 SW 按 media_hash 去重吞掉）。 */
  function pickBestIdx(pl) {
    let bi = 0, bh = -1;
    (pl || []).forEach((p, i) => { const h = (p && p.h) || 0; if (h > bh) { bh = h; bi = i; } });
    return bi;
  }
  async function onDownloadRow(m, p, btn, row) {
    /* ★ [cf-q3] 守卫不能再静默 return。
       原来 `if (!m || !p || btn.disabled) return false;` 什么都不说，
       用户看到的就是「点了完全没反应」—— 分不清是没点中、数据缺失还是按钮卡死。
       现在：数据缺失给明确提示；按钮卡在 disabled 就当场解开并提示重点一次。 */
    if (!m || !p) { toast('Cannot start: quality data missing — reopen the panel'); return false; }
    if (btn.disabled) {
      btn.disabled = false;
      btn.textContent = '↓ Download';   /* DL_LABEL_DEDUP：格式在下拉里，按钮只写动作 */
      toast('Button was stuck — click again');
      return false;
    }
    /* DL_TRACE：定位「点了没反应 / 没进度」卡在哪一环。
       面板控制台按 [CF-DL] 过滤即可看到。 */
    try { console.log('[CF-DL] click hash=' + String(m && m.hash) + ' pl=' + ((m && m.playlist) || []).length + ' src=' + ((p && p.__srcKind) || 'base') + ' v=' + String(p && p.video).slice(0, 40)); } catch (e) {}
    btn.disabled = true;
    btn.textContent = 'Starting…';
    /* ★ [cf-q5] 免费额度：先向服务端预留一次。
       · 返回 {ok:false,error:'LIMIT'} → 到限额了，拦下并就地显示升级卡
       · 额度服务无响应/异常 → 拒绝启动，不能绕过免费次数限制
       预留成功拿到的 ticket 存起来，下载失败/取消时 release（所以「失败不扣次数」是真的）。 */
    let qTicket = '';
    const quotaDenied = (message) => {
      qTicket = '';
      btn.disabled = false;
      btn.textContent = '↓ Download';
      toast(message);
      return false;
    };
    try {
      const CL = (typeof CF_License !== 'undefined' && CF_License) || (window.CF_License) || null;
      if (!CL || typeof CL.quotaReserve !== 'function') {
        return quotaDenied('Cannot verify your free allowance — try again when the service is available');
      }
      qTicket = 'q_' + (m.hash || 'x') + '_' + Date.now().toString(36);
      const q = await CL.quotaReserve(qTicket);
      if (q && q.ok === false && q.error === 'LIMIT') {
        state.quota = Object.assign({}, q, { ok: true });
        state.__sig = '';                 // 强制重绘，让升级卡片立刻出现
        btn.disabled = false;
        btn.textContent = '↓ Download';   /* DL_LABEL_DEDUP：格式在下拉里，按钮只写动作 */
        toast('Daily free limit reached — upgrade for unlimited');
        render();
        return false;
      }
      if (!q || q.ok !== true) {
        return quotaDenied('Cannot verify your free allowance — try again when the service is available');
      }
      state.quota = Object.assign({ ok: true, pro: !!q.pro, limit: q.limit, remaining: q.remaining }, {});
      if (q.pro || q.unlimited) qTicket = '';
    } catch (e) {
      return quotaDenied('Cannot verify your free allowance — try again when the service is available');
    }
    try {
      /* ★ PREPARE_STATE：SW 现在会回包 download_id（原来是"不同步回包"→ 永远 undefined）。
         拿到就记 pending，让这一行在真实条目出现前保持"准备中"；
         SW 明确回 ok:false 就直接提示（不再静默）；8s 拿不到回包 = 旧 SW / 超时 →
         按老行为走（不记 pending，下面的 2.5s 解冻兜底照旧生效）。 */
      try { if (state.prepFail) delete state.prepFail[String(m.hash || '')]; } catch (e) {}   /* PREPARE_FAIL：新一次开下先清旧失败记账 */
      let _res = null;
      try {
        _res = await Promise.race([
          Promise.resolve(startDownload(m, p, undefined, qTicket)),
          new Promise((r) => setTimeout(() => r(null), 30000)),
        ]);
      } catch (e) { throw e; }
      try {
        if (_res && _res.ok && _res.download_id && !_res.desktop) {
          state.pending = state.pending || {};
          state.pending[String(m.hash || '')] = { id: String(_res.download_id), at: Date.now() };
          try { globalThis.__cfPrepareDbg = { at: Date.now(), hash: String(m.hash || ''), id: String(_res.download_id) }; } catch (e2) {}
        } else if (_res && _res.ok === false) {
          throw new Error(String(_res.error || 'Download was rejected').slice(0, 80));
        }
      } catch (e) { throw e; }
      if (_res?.desktop && qTicket) await window.CFDesktop.attachTicket(_res.download_id, qTicket);
      else if (qTicket) { try { state.qtickets = state.qtickets || {}; state.qtickets[m.hash] = qTicket; } catch (e) {} }
      toast('Downloading: ' + S(m.title).slice(0, 30));
      // 立刻刷新，让这一行马上切到「进行中」形态
      setTimeout(() => { tick(); }, 600);
      // 稍后再刷一次：若这次被免费版拦截，advertize_premium.blocked 会置位，
      // 提示条到那时才出现（下载成功则永远不出现）
      setTimeout(() => { tick(); }, 2500);

      /* ★★ disabled 必须**自动恢复**，否则按钮会永久卡死。
         现象：点了下载没反应，再点多少次都没反应。
         原因：onDownloadRow 开头 `if (btn.disabled) return`，而 btn.disabled 一旦
         置 true，只有 render() 重建这个按钮才会清掉；当 structureSig() 没变时
         render() 走的是**增量更新**（updateDynamic），按钮 DOM 不重建 ——
         disabled 就一直留着，之后所有点击都被守卫挡掉。
         真实发生路径：第一次点击时如果消息没派发成功（SW 那时还没准备好 /
         媒体数据还没齐），用户和测试脚本的重试全部撞在这个 dead button 上，
         表现为「点了完全没反应」、SW 里根本没有任务。
         做法：2.5 秒后若这一行仍未进入下载态（行还在、按钮还是同一个），
         就把 disabled 解开 —— 宁可让用户多点一次，也不要给一个死按钮。 */
      setTimeout(() => {
        if (btn.isConnected && btn.disabled && row.isConnected
            && !row.classList.contains('busy')
            && !(state.pending && state.pending[String(m.hash || '')])) {   /* PREPARE_STATE：准备中的任务不能被解冻成空闲 */
          btn.disabled = false;
          btn.textContent = '↓ Download';   /* DL_LABEL_DEDUP：格式在下拉里，按钮只写动作 */
          row.classList.add('retry-hint');
          setTimeout(() => row.classList.remove('retry-hint'), 1600);
        }
      }, 2500);
      return true;
    } catch (e) {
      /* ★ [cf-q5] 开下就失败 → 把预留的次数还回去 */
      if (qTicket) { try { const CL = (typeof CF_License !== 'undefined' && CF_License) || window.CF_License; if (CL && CL.quotaRelease) await CL.quotaRelease(qTicket); } catch (e2) {} }
      btn.disabled = false;
      btn.textContent = '↓ Download';   /* DL_LABEL_DEDUP：格式在下拉里，按钮只写动作 */
      toast('Could not start: ' + String(e?.message || e).slice(0, 40));
      return false;
    }
  }

  /* ---------------- 批量下载（Batch）----------------
     调研缺口②「播放列表/批量」的 v1：
       · 分P 页一键全下（site.parts，B站 videoData.pages）
       · 或粘贴多条 URL —— 每条：后台开 tab → 轮询 siteFormats → onDownloadRow → 关 tab
     ★ 行 hash 必须按 URL 唯一（渲染分支 'site:'+site.site 是固定值，
       批量同站多条会被 SW 按 media_hash 去重吞掉）。 */
  function pickBestIdx(pl) {
    let bi = 0, bh = -1;
    (pl || []).forEach((p, i) => { const h = (p && p.h) || 0; if (h > bh) { bh = h; bi = i; } });
    return bi;
  }
  async function waitTabReady(tabId, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < (timeout || 25000)) {
      let st = null;
      try { st = (await chrome.tabs.get(tabId)).status; } catch { return false; }
      if (st === 'complete') return true;
      await new Promise((r) => setTimeout(r, 400));
    }
    return false;
  }
  async function batchOne(u, i, n) {
    let tab = null;
    try {
      toast('Batch ' + (i + 1) + '/' + n + ': ' + u.slice(0, 40));
      tab = await chrome.tabs.create({ url: u, active: false });
      await waitTabReady(tab.id, 25000);
      await new Promise((r) => setTimeout(r, 1200));   /* SPA 水合时间 */
      let site = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 20000) {
        try { site = await window.__cfSite.siteFormats(tab.id, u); } catch { site = null; }
        if (site && site.items && site.items.length) break;
        await new Promise((r) => setTimeout(r, 1200));
      }
      if (!site || !site.items || !site.items.length) { toast('Batch ' + (i + 1) + ': no media found'); return false; }
      const m = {
        hash: 'site:' + site.site + ':' + Date.now().toString(36) + '_' + i,
        type: site.site, title: site.title, duration: site.duration,
        initiator: '', thumbnail: '', hasDrm: false, isYoutube: false,
        masterUrl: '', cache: 'default', headers: null, tabId: tab.id,
        playlist: site.items.map((it) => ({
          h: Number(it.h) || heightFromLabel(it.label), w: Number(it.w) || null, bw: Number(it.bw) || bitrateFromLabel(it.label),
          demuxer: 'mp4', video: it.url, audio: it.audio || '',
          contentLength: (it.size || 0), estimatedSize: Number(it.estimatedSize) || 0, audioBw: Number(it.audioBw) || 0,
          alts: Array.isArray(it.alts) ? it.alts : [],
          audioAlts: Array.isArray(it.audioAlts) ? it.audioAlts : [],
        })),
      };
      const idx = pickBestIdx(m.playlist);
      const holder = document.createElement('div');
      holder.style.display = 'none';
      const rowEl = el('div', 'mrow');
      const btnEl = el('button', 'dl', '↓ Download');
      rowEl.append(btnEl); holder.append(rowEl); document.body.append(holder);
      let accepted = false;
      try { accepted = await onDownloadRow(m, m.playlist[idx], btnEl, rowEl); }
      finally { holder.remove(); }
      return accepted === true;
    } catch (e) { try { console.error('[CF-BATCH]', e); } catch {} toast('Batch item failed'); return false; }
    finally { try { if (tab) await chrome.tabs.remove(tab.id); } catch {} }
  }
  async function batchRun(urls) {
    const list = (urls || []).map((x) => String(x || '').trim()).filter((x) => /^https?:\/\//.test(x));
    if (!list.length) { toast('No URLs'); return; }
    let ok = 0;
    for (let i = 0; i < list.length; i++) if (await batchOne(list[i], i, list.length)) ok++;
    toast('Batch done: ' + ok + '/' + list.length + ' queued');
  }
  function startBatchFlow() {
    (async () => {
      const access = await CF_License.status();
      if (!access.pro) { openMembership(); return; }
      let parts = [];
      try { const site = await window.__cfSite.siteFormats(null, null); parts = site?.parts || []; } catch {}
      CF_Batch.open({ parts, runOne: batchOne });
    })().catch(() => toast('Could not open batch downloads. Try again.'));
  }

  /* ---------------- 下载（行内触发） ---------------- */
  /* ---------------- 主题 ----------------
     ★ 2026-10-31：不再读 `cf_lang`，也不再有 `browserLang()`。
       语言下拉已随「全英文」改造移除，`cf_lang` 永远不会有人写入；
       `browserLang()` 只被那个下拉用过，删除后是零调用点的死函数。
       扩展现在统一英文（设置面板靠 build-fork 5r 只保留 `_locales/en` 实现回退）。 */
  async function applyPrefs() {
    try {
      const s = await chrome.storage.local.get(['cf_palette', 'cf_names']);
      if (PALETTES.includes(s.cf_palette)) state.palette = s.cf_palette;
      if (s.cf_names && typeof s.cf_names === 'object') state.names = s.cf_names;
    } catch {}
    document.documentElement.setAttribute('data-cf-theme', state.palette);
  }

  /* ---------------- 挂载 ---------------- */
  function mount() {
    if (!document.getElementById('cf-v3')) {
      const root = el('div');
      root.id = 'cf-v3';
      document.body.prepend(root);
    }
    render();
  }

  /* ---------------- 站点规则取数（优先） ----------------
     参照 ext-ytt 的 dlSiteLoad / dlSniffLoad 三层顺序（它的注释里记着同一个坑：
     「规则层异常/取不到 → 退回通用嗅探」，写成早退就会变成死代码）：
       ① 当前页有站点规则且取到档位 → 用它（TikTok/抖音/B站 能拿到页面里的多档直链）
       ② 否则 → 用扩展嗅探到的媒体（readMedia）
       ③ 都没有 → 空态
     注意①的结果要**替换**而不是追加：规则档位和嗅探条目往往指向同一段流，
     一起显示就会出现「同一视频两行」或「一行空壳 + 一行真实档位」。 */
  /* ---------------- YouTube 字幕探活（③，2026-10-06） ----------------
     用户指令「字幕先做 YouTube」。边界：**只做字幕，不建 YouTube 下载规则**（商店红线不碰）。
     数据源实测（scout-yt-subs.mjs）：api/timedtext?type=list 匿名/页内都返回**空体**（已废）；
     而页面里现成的 ytInitialPlayerResponse.captions.captionTracks 有全部轨 + 签名 baseUrl。
     于是零网络请求：executeScript 进 MAIN world 读出来即可（带 cookie 的 timedtext 不需要）。 */
  /* YT 封面是确定性地址：视频 id 已知 → i.ytimg.com/vi/<id>/hqdefault.jpg（必然生成） */
  /* YT 封面/探针实现已搬到 content/platforms/youtube.js（下面用策略取） */
  /* ★ THUMB_TEMPLATE（2026-10-12）：封面地址模板走**规则数据**（{id} 占位）→
     改域名/尺寸（hqdefault→maxresdefault 等）只改 JSON + 远程发版，不用发版扩展。
     优先级：数据模板 → 平台钩子（老规则兜底）→ 内置默认。 */
  const ytThumb = (id) => {
    const tpl = (state.caps && state.caps.thumbTemplate) || '';
    if (tpl) return String(tpl).replace('{id}', String(id || ''));
    const p = _ytPol();
    return (p && typeof p.thumb === 'function') ? p.thumb(id) : ('https://i.ytimg.com/vi/' + id + '/hqdefault.jpg');
  };
  /* ★ NAV_PLACEHOLDER（用户：「页内换了视频后，读取显示还是很慢」）：
     实测时间线 —— 跳转后**播放器要 3~5s 才开始拉新流**（站点侧，改不了），
     这期间面板只有通用空态，看着像"没反应"。
     这里用页面里**现成**的数据（ytInitialPlayerResponse.videoDetails）零额外网络拿到
     标题/时长/封面 → 面板立刻显示新视频身份 + "正在读取档位…"，档位一到就换成真行。 */
  async function probePageMeta(tabId, pageUrl) {
    /* ★ PAGEMETA_IDRE（2026-10-13，修 TikTok 同视频两行）：原来这里**硬编码 YouTube** 的
       /[?&]v=/ 与 /shorts/ → TikTok 的 /@user/video/<id> 取不到 id → 直接 return
       → 规则里配的 pageMeta 完全无效（实测 hasPageMeta=false）→ pageTitle 落到 tabTitle
       （页面标题）→ 嗅探行标题="TikTok - Make Your Day" → 同一视频两条行。
       现在 id 正则可由规则 pageMeta.idRe 提供；缺省 = 原 YouTube 正则（YouTube 零影响）。 */
    const _pmIdRe = (state.caps && state.caps.pageMeta && state.caps.pageMeta.idRe) || '';
    const m = (_pmIdRe ? (new RegExp(_pmIdRe).exec(pageUrl || '')) : null)
      || /[?&]v=([\w-]{6,})/.exec(pageUrl || '')
      || /\/shorts\/([\w-]{6,})/.exec(pageUrl || '');
    const yid = m ? m[1] : '';
    if (!yid) { state.pageMeta = null; return; }
    /* 同一视频只探一次 —— 但**duration 还缺**时允许 2 秒后再探：
       否则第一次探到 0（数据还没就绪）就会永久为 0（PAGEMETA_DUR_FALLBACK）。
       30 秒还拿不到就放弃，避免每 tick 空转一次探针。 */
    if (state.pageMeta && state.pageMeta.id === yid) {
      const _age = Date.now() - Number(state.pageMeta.at || 0);
      if (state.pageMeta.duration || _age < 2000 || _age > 30000) return;
    }
    state.pageMeta = { id: yid, title: '', thumb: ytThumb(yid), duration: 0, at: Date.now() };
    /* ★ 站内 SPA 换视频后 `ytInitialPlayerResponse` 不再更新 → 探针拿不到新 id 的时长（duration 停在 0）。
       曾试过直接用 <video>.duration 兜底，实测**读到的是广告时长**（10s vs 真视频 221s，见 diag322.out.log）——
       错值会被 dropFragments/currentBy 当基准用，比 0（不启用该过滤）更危险，故不补。
       保留：探针内 JSON 缺时长时读 video 元素；以及 duration 仍为 0 时 2 秒后允许再探一次。 */
    try {
      /* ★ YouTube 数据驱动（2026-10-11）：平台没有 pageMetaFunc 钩子时，用规则里的
         params.pageMeta 配置驱动**通用探针** DATA_PAGEMETA_FN（配置经 args 传入）。 */
      const _pmCfg = (state.caps && state.caps.pageMeta) || null;
      const _pmFn = (_ytPol() || {}).pageMetaFunc || (_pmCfg ? DATA_PAGEMETA_FN : null);
      if (!_pmFn) { state.pageMeta = null; return; }
      const res = await chrome.scripting.executeScript({
        target: { tabId }, world: 'MAIN',
        args: _pmCfg ? [yid, _pmCfg] : [yid],
        func: _pmFn,
      });
      const out = (res && res[0] && res[0].result) || null;
      /* 面板侧再校验一次 videoId：宁可晚一点显示，也绝不显示错的视频 */
      try { globalThis.__cfPageMeta = { id: yid, got: !!out, title: (out && out.title) || '', at: Date.now() }; } catch (e) {}
      if (out && out.videoId === yid && state.pageMeta && state.pageMeta.id === yid) {
        state.pageMeta = { id: yid, title: out.title || '', thumb: out.thumb || ytThumb(yid),
          duration: out.duration || 0, at: Date.now() };
        render();
      } else if (state.pageMeta && state.pageMeta.id === yid) {
        /* 没等到（页面数据还没换/超时）→ 清空，让下一个 tick 重新探一次
           （否则"同一视频只探一次"会把它永久挡在门外，加载态就再也不出现）。 */
        state.pageMeta = null;
      }
    } catch (e) {}
  }
  async function probeYtSubs(tabId, pageUrl) {
    const m = /[?&]v=([\w-]{6,})/.exec(pageUrl || '') || /\/shorts\/([\w-]{6,})/.exec(pageUrl || '');
    const yid = m ? m[1] : '';
    if (!yid) return;
    if (state.subs && state.subs.id === yid) return;          /* 同一视频只探一次（SPA 反复 tick） */
    state.subs = { id: yid, pageUrl: pageUrl || '', thumb: ytThumb(yid), tracks: [], probing: true };
    const _sc = (state.caps && state.caps.subs) || null;   /* ★ 数据字幕配置 */
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        /* ★ YouTube 数据化（2026-10-11）：平台没有 subsFunc 钩子时，用规则 params.subs 驱动通用探针 */
        func: (_ytPol() || {}).subsFunc || ((_sc && DATA_SUBS_FN) ? DATA_SUBS_FN : (() => ({ tracks: [], probe: {} }))),
        ...((_ytPol() || {}).subsFunc ? {} : { args: [_sc] }),
      });
      const _r = (res && res[0] && res[0].result) || {};
      const tracks = Array.isArray(_r) ? _r : (_r.tracks || []);   /* 兼容旧返回（数组） */
      const _probe = (_r && _r.probe) || {};
      /* 排序：手动轨优先（kind=''），en 优先 —— CC 默认下第一条 = 英文字幕优先 */
      tracks.sort((a, b) => (a.kind ? 1 : 0) - (b.kind ? 1 : 0)
        || (/^en/.test(b.lang) ? 1 : 0) - (/^en/.test(a.lang) ? 1 : 0));
      if (state.subs && state.subs.id === yid) {
        if (!tracks.length) {
          /* ★ 0 轨不缓存（实测 bug）：页面数据可能还没就绪 —— 若在这里当成"已探过"，
             之后永远不再重探，格式条就再也不会出现。清空 → 下个 tick 重探。 */
          state.subs = null;
          return;
        }
        state.subs = { id: yid, pageUrl: pageUrl || '', tabId, thumb: ytThumb(yid), tracks,
          hasContent: !!(_probe && _probe.len > 0), probe: _probe, probing: false };
        try {
          globalThis.__cfSubsDbg = { id: yid, n: tracks.length,
            content: (_probe && _probe.len) || 0, fmt: (_probe && _probe.fmt) || '',
            status: (_probe && _probe.status) || 0,
            langs: tracks.map((t) => t.lang + (t.kind === 'asr' ? '+auto' : '')).join(','), at: Date.now() };
        } catch (e) {}
        render();   /* 无条件重绘：封面回退/0轨视频都依赖它（结构没变时 updateDynamic 不重建缩略图） */
      }
    } catch (e) { if (state.subs && state.subs.id === yid) state.subs.probing = false; }
  }

  async function readSiteFormats(tab) {
    if (!window.__cfSite || typeof window.__cfSite.siteFormats !== 'function') return { pending: true, items: [] };   /* SITE_PENDING_MARK：还没法检查 ≠ 没有规则 */
    try {
      let t = tab;
      /* ★ SITE_TAB_FALLBACK：活动标签不是网页时，自动找「最近访问过的网页标签」。
         为什么必须这样：面板自己就是一个标签页，浏览器/ Playwright 都会把它设为活动，
         于是 t.url 是 chrome-extension://… → 命中下面那行 `!/^https?:/` 守卫
         → **直接 return null** → 面板回落嗅探器。
         实测后果：站点规则在面板渲染时**从来没生效过** —— TikTok 的规则明明返回
         2 条 v19 档位（带体积），面板却用嗅探到的 v16（恒 403）→ size_short 下载失败。 */
      if (!t || !/^https?:/i.test(t.url || '')) {
        const act = (await chrome.tabs.query({ active: true, currentWindow: true }))[0] || null;
        if (act && act.id && /^https?:/i.test(act.url || '')) t = act;
        else {
          /* ★ P0′（S1）：只认**探活确认**过的页面（mediaScope 里探过），
             不再按 `lastAccessed` 猜「最近访问过的网页标签」—— 那个页面可能是**别的站**，
             是接管模式下 8 套回归 5 套假失败的根因。探不到 → null（返回 pending 空态，不乱取）。 */
          const all = await chrome.tabs.query({}).catch(() => []);
          const pid = (() => { try { return state.probedTabId; } catch (e) { return null; } })();
          t = (pid != null) ? ((all || []).find((x) => x.id === pid) || null) : null;
        }
      }
      if (!t || !t.id || !/^https?:/i.test(t.url || '')) return { pending: true, items: [] };   /* SITE_PENDING_MARK */
      /* YT_SUBS_PROBE：YouTube watch/shorts → 探字幕轨（每视频一次，state.subs 缓存） */
      /* ★ PAGEMETA_CALL_BY_DATA（2026-10-13，修 TikTok 同视频两行）：
         原来这里硬编码 `youtube.com/(watch|shorts)` 才调 probePageMeta ——
         于是规则里给 TikTok 配的 pageMeta（idRe/global/paths）**根本不会被调到**（实测 hasPageMeta=false）
         → pageTitle 落到 tabTitle（页面标题）→ 嗅探行标题="TikTok - Make Your Day" → 同一视频两条行。
         现在：**该站规则声明了 pageMeta 就调**（数据驱动）；probeYtSubs 仍限 YouTube（字幕是 YouTube 能力）。
         ⚠️ 此处 state.caps 可能尚未赋值（siteFormats 在下方才调用）→ 用 capsFor 现取配置。 */
      try {
        const _capsNow = await window.__cfSite.capsFor(t.url).catch(() => null);
        if (_capsNow && _capsNow.pageMeta) probePageMeta(t.id, t.url).catch(() => {});
      } catch (e) {}
      if (t.url && /youtube\.com\/(watch|shorts)/.test(t.url)) {
        probeYtSubs(t.id, t.url).catch(() => {});
      }
      const r = await window.__cfSite.siteFormats(t.id, t.url);
      /* ★ P1′ 站点能力表：把该站的 sniffBlock 等规则数据取到 state.caps ——
         共享过滤函数（isSiteAsset 等）只读它，代码里不再写站点特征字符串。 */
      try { state.caps = (await window.__cfSite.capsFor(t.url)) || null; } catch (e) { state.caps = null; }
      /* ★ 把当前站的 titleClean 数据暴露出去：平台文件的 __cfFbCleanTitle 据此走**数据路径**
         （既有 test-fb-title-clean.mjs 的 14 例×两侧随即成为"数据 ≡ 原 JS"的等价性证明）。 */
      try { globalThis.__cfTitleCleanCfg = (state.caps && state.caps.titleClean) || null; } catch (e) {}
      try { globalThis.__cfFragCfg = (state.caps && state.caps.fragments) || null; } catch (e) {}
      /* SITE_DBG_EXPOSE：把本次取规则的结果挂到 window.__cfSiteDbg，供测试探针读取。
         排查「规则明明有数据、面板却回落嗅探」时，光看外面猜不出 tab 是哪个、
         matched 真假、items 几条 —— 这三个值全在这个函数内部。 */
      try {
        globalThis.__cfSiteDbg = {
          tabId: t && t.id, tabUrl: String((t && t.url) || '').slice(0, 70),
          matched: !!(r && r.matched), ok: !!(r && r.ok), drm: !!(r && r.drm),
          n: (r && r.items && r.items.length) || 0,
          err: String((r && r.error) || '').slice(0, 60),
          why: String((r && (r.why || r._why)) || '').slice(0, 110),
          at: Date.now(),
        };
      } catch (e) {}
      if (!r || !r.matched) return null;
      /* ★ [5t17] DRM 判断必须排在 ok 守卫**之前**：
         DRM 视频的 siteFormats 返回 ok=false（因为没有可取档位），
         先判 `r.ok !== true` 会直接 return null，把 DRM 分支吞掉 →
         回退到嗅探器 → 面板显示通用空态，用户以为扩展没识别到。
         （这是本轮自己踩的坑：实测 76979871 面板仍显示 720p 档位。） */
      if (r.drm) {
        return {
          site: r.site || '', title: t.title || 'Untitled video',
          duration: 0, items: [], hint: r.error || '', drm: true,
        };
      }
    /* SITE_FAIL_NO_SNIFF_FALLBACK：规则**匹配了但取不到数据**时，返回带原因的空态，
       绝不退回通用嗅探 —— 嗅探到的是页面**预播流**。
       实测抖音 8 行里有 7 行是 0.2MB 碎片，只有一条 581.4MB 是真视频；
       退回嗅探等于把预播碎片当成视频列给用户，用户点哪条都下不到想要的东西。
       与上面的 matched:false（本来就没规则）严格区分：那种照常退回嗅探。 */
    /* ★ NO_BLOCKING_RETRY：这里曾经加过「规则没数据就 300ms×30 / 1.5s×6 重试」，
       实测证明是错的 —— 它 await 在本函数里，把**每次 tick 阻塞最长 9 秒**，
       用户看到的现象就是「识别得太慢」。
       证据（面板 200ms 细采样）：2.0s~7.8s 一直是 matched=true ok=false n=0，
       且 retried 恒 0 —— 重试从没让它成功过，纯粹是在拖时间。
       正确做法：本函数**立即返回**当前状态，交给正常 tick 重查；
       靠「规则 matched 但没数据时不渲染可点的嗅探行」（SITE_PENDING_NO_SNIFF）
       来防止用户点到静态资源。 */
    if (r.ok !== true || !r.items || !r.items.length) {
      /* ★ FEED_MEDIA_OK（实测：TikTok 首页 feed）：引擎在 feed 页把媒体**直接发给 SW 入库**
         （不走档位 items）。此时若按"规则失败"处理，UI 会用失败空态把已入库的 feed 行盖掉
         —— 诊断实况 branch=failed-or-pending、mediaLen=3、rows=0。
         引擎用 feed:true 明确标记这种情形 → 这里豁免，让渲染落到 sniff 分支显示媒体行。 */
      if (r && r.feed === true) {
        return { site: r.site || '', title: r.title || (t && t.title) || '', duration: 0, items: [], failed: false, feed: true };
      }
      return {
        site: r.site || '', title: (r.title || (t && t.title)) || '',
        duration: 0, items: [],
        hint: (r && r.error) || '页面里没取到数据（可能需要登录或改版了）',
        failed: true,
      };
    }
      // 归一成 readMedia 的条目形状，好让 UI 渲染逻辑完全复用
      return {
        site: r.site,
        title: r.title || t.title || 'Untitled video',
        /* DURATION_UNIT_PANEL：引擎已统一成**秒**，这里不再 /1000。
           原来写死按毫秒换算，而 TikTok/Facebook 的规则给的是秒 →
           时长恒 0 → 体积也算不出（用户报「TikTok 不显示大小」）。 */
        duration: Math.round(Number(r.duration) || 0),
        //   就是因为请求没带 Referer。规则里明明写了 patchHeaders: 'page'，
        //   但此前 UI 从未读取这个字段（grep 全文件 0 处使用）→ 等于白配。
        patchHeaders: !!r.patchHeaders,
        /* ★★★ SITE_ITEMS_FIX：这里原来**忘了返回 items** —— 渲染处那句
           `else if (site && site.items && site.items.length)` 因此永远不成立，
           **站点规则在面板渲染时从来没生效过**，每次都回落嗅探器。
           实测证据（面板自报诊断 __cfSiteDbg）：matched=true ok=true n=2，
           但渲染出来的行 type=http_playlist（嗅探），不是 site:tiktok。
           具体危害：TikTok 用嗅探到的 v16-webapp-prime（恒 403）而不是规则给的
           v19-webapp-prime（带体积）→ size_short 下载失败；bilibili 同理用不到规则。 */
        items: r.items,
        /* ★ THUMB_PASS（2026-10-11）：这里原来**没有透传 thumb** —— 引擎按规则 `params.thumbPath`
           取回的封面在 readSiteFormats 归一化这一步被丢掉 → 站点行 `thumbnail: normThumb(site.thumb)`
           恒为空 → 面板 `.thumb` 里永远没有 img（verify-thumb 的 A6/A7 实测失败）。
           与下面 4072 注释里那条「忘了返回 items」是**同一类漏字段** bug。 */
        thumb: r.thumb || '',
        id: r.id || '',
        pageUrl: t.url || '',
      };
    } catch { return null; }
  }

  /* ---------------- 过滤「空壳媒体」 ----------------
     实测抖音页面：扩展嗅探会报 4 个 media，但每个的 playlist **都是空的**
     （直播页/未登录页没有直链）。UI 若照单全收，用户看到的就是 4 行
     一模一样的「Untitled video / MP4 · Default」——看起来像坏了。
     做法：剔掉「没有任何可用档位」的条目。
     ⚠️ 全部被剔掉时返回空数组并带上 allShells=true，让 UI 显示
        「检测到媒体但取不到可用清晰度」这类**说明性空态**，
        而不是 4 行空壳，也不是干巴巴一句「没找到视频」。 */
  /* ---------------- 平台策略入口（实现见 content/platforms/*.js） ----------------
     用户要求（2026-10-09）：「把每一个视频平台分开做一个文件，经常改一个平台其他文件就出问题」。
     约定：**平台判断只写进各自平台文件**（youtube.js / tiktok.js / …），共享面板只调这几个入口。
     新增平台 = 新写一个 content/platforms/<平台>.js + 在 sidebar.html/popup.html 加一行 <script>，
     不需要回来改这个文件。 */
  const _polOf = (url) => { try { return (window.CFPlatform && window.CFPlatform.pick(url)) || null; } catch (e) { return null; } };
  const _ytPol = () => _polOf('https://www.youtube.com/');

  /* ══════════════════════════════════════════════════════════════════════
     ★ P1 数据驱动解释器（2026-10-11，用户：「最极致的做到能远程发版」）
     目的：站点适配逻辑不再写成 JS 函数，而是**规则 JSON 里的配置**，由下面这些
     **不含任何站点名**的通用解释器执行 → 改站点 = 改数据 = 远程发版即可。
     配置形状（写在站点规则的 params 里，随 rules/deploy-rules 远程下发）：
       detail: { path: ["/video/(\\d{6,})"], query: ["modal_id","vid"], minLen: 6 }
       active: { sources: [ {from:"urlQuery",key:"modal_id"},
                             {from:"urlPath",re:"/video/(\\d{6,})"},
                             {from:"index",global:"__cfDYIndex",idFrom:"urlQuery:modal_id",
                              fields:{desc:"desc",durMs:"duration"}} ],
                 videoSelector: "video" }
       panel:  { mode: "accumulate"|"single"|"grid",
                 currentBy: ["desc","durSec","srcPath","id"], keepSeen: true }
     ══════════════════════════════════════════════════════════════════════ */
  const _normKey = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  /* ★ feed 媒体 hash（item ②，2026-10-11）：与 service/main-v2.js 里同名算法**必须逐字一致**
     （feed 媒体的 hash = media_hash_feed_ + numericHash(item.id)）。前缀由数据给（feedHashPrefix）。 */
  function _numericHash(str) {
    let a = 0, b = 0;
    for (let i = 0; i < str.length; i++) {
      const h = str.charCodeAt(i);
      a = Math.imul(a ^ h, 2654435761);
      b = Math.imul(b ^ h, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507);
    b = Math.imul(b ^ (b >>> 13), 3266489909);
    return 4294967296 * (2097151 & b) + (a >>> 0);
  }
  const _feedHashOf = (prefix, id) => String(prefix || 'media_hash_feed_') + _numericHash(String(id || ''));

  function _dedupeByHash(items) {
    const s = new Set(); const out = [];
    for (const m of (items || [])) { const h = String((m && m.hash) || ''); if (!h || s.has(h)) continue; s.add(h); out.push(m); }
    return out;
  }

  /* ★ dataFragments（YouTube 数据化，2026-10-11）：碎片行过滤的**数据实现**。
     判据全部来自数据（fragments{durTolSec,sizeRatio}）：本页存在"完整行"（有真标题且时长≈页面时长±tol）
     → 丢掉"无真标题、无时长、且最大档体积 < 完整行 × ratio"的候选行；无完整行时一条不丢。 */
  function dataFragments(list, pageDur, cfg) {
    try {
      const fr = cfg || {};
      const pmd = Number(pageDur) || 0;
      const tol = Number(fr.durTolSec) || 2;
      const ratio = Number(fr.sizeRatio) || 0.5;
      let out = Array.isArray(list) ? list : [];
      if (!pmd || out.length < 2) return out;
      const durOf = (m) => Number(m && m.duration) || 0;
      const hasT = (m) => !!String((m && m.__realTitle) || '').trim();
      const maxBytes = (m) => { let b = 0; for (const pl of ((m && m.playlist) || [])) { const x = Number(pl && pl.contentLength) || 0; if (x > b) b = x; } return b; };
      const full = out.find((m) => hasT(m) && Math.abs(durOf(m) - pmd) <= tol);
      const fb = full ? maxBytes(full) : 0;
      if (!full || !fb) return out;
      return out.filter((m) => {
        if (hasT(m) || durOf(m)) return true;
        const b = maxBytes(m);
        return !(b > 0 && b < fb * ratio);
      });
    } catch (e) { return list; }
  }
  try { globalThis.__cfFragRaw = dataFragments; } catch (e) {}   /* 测试钩子 */

  /* ★ DATA_SUBS_FN（YouTube 数据化）：**通用**字幕轨探针（MAIN world，配置走 args）。
     形状（规则 params.subs）：
       { globals:['ytInitialPlayerResponse'],
         paths:['captions.playerCaptionsTracklistRenderer.captionTracks'],
         fallbackPlayer:{ elementId:'movie_player', getOption:['captions','tracklist'] },
         langPath:'languageCode', kindPath:'kind', namePaths:['name.simpleText','name.runs.0.text'],
         urlPath:'baseUrl', urlSuffix:'&fmt=vtt', requireLang:true } */
  const DATA_SUBS_FN = (cfg) => {
    const c = cfg || {};
    const pick = (o, p) => { try { return String(p).split('.').reduce((x, k) => (x == null ? undefined : x[k]), o); } catch (e) { return undefined; } };
    try {
      let tracks = [];
      for (const g of (c.globals || ['ytInitialPlayerResponse'])) {
        const p = window[g];
        if (!p) continue;
        for (const path of (c.paths || [])) {
          const t = pick(p, path);
          if (Array.isArray(t) && t.length) { tracks = t; break; }
        }
        if (tracks.length) break;
      }
      if (!tracks.length && c.fallbackPlayer) {
        try {
          const pl = document.getElementById(c.fallbackPlayer.elementId || 'movie_player');
          const opt = c.fallbackPlayer.getOption || [];
          const tl = (pl && typeof pl.getOption === 'function') ? pl.getOption(opt[0], opt[1]) : [];
          if (Array.isArray(tl) && tl.length) tracks = tl;
        } catch (e) {}
      }
      const list = (tracks || []).map((t) => {
        let name = '';
        for (const np of (c.namePaths || [])) { const v = pick(t, np); if (v) { name = String(v); break; } }
        const base = pick(t, c.urlPath || 'baseUrl');
        return {
          lang: String(pick(t, c.langPath || 'languageCode') || ''),
          kind: String(pick(t, c.kindPath || 'kind') || ''),
          name: name,
          url: base ? String(base) + String(c.urlSuffix || '') : '',
        };
      }).filter((x) => (c.requireLang === false ? true : !!x.lang));
      return { tracks: list, probe: { status: 0, len: 0, fmt: '' } };
    } catch (e) { return { tracks: [], probe: { status: 0, len: 0, err: 'throw' } }; }
  };

  /* ★ titleClean DSL（Facebook 数据化，2026-10-11）：把站点专用的**文本清洗**做成数据。
     形状（规则 params.titleClean）：
       { segSep:'·', maxLen:120,
         stripPrefix:['^关注\\s*'], dedupFirstSeg:'^(.{2,60}?)\\s+\\1$',
         stripSuffix:['\\s*(展开|See more)\\s*$'], stripAny:['隐藏(翻译|字幕)'],
         dropAny:['\\d{1,2}:\\d{2}'], metaDrop:['…前'], dropSegEq:['关注','原声'], metaOnly:'^(…)$' }
     执行顺序与原 JS 实现**逐字对齐**：stripPrefix → dedupFirstSeg → stripSuffix(i) → stripAny(g)
       → dropAny(g，替空格) → metaDrop(g，替空格) → 按 segSep 切分 → 丢空/丢 dropSegEq/丢 metaOnly
       → 相邻去重 → 用 ' segSep ' 连接 → 截断 maxLen。 */
  function dataTitleClean(raw, cfg) {
    if (!cfg) return '';
    try {
      const s0 = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
      if (!s0) return '';
      const re = (p, f) => { try { return new RegExp(p, f || ''); } catch (e) { return null; } };
      const stripMeta = (s) => {
        let t = String(s);
        for (const p of (cfg.metaDrop || [])) { const r = re(p, 'g'); if (r) t = t.replace(r, ' '); }
        return t.replace(/\s+/g, ' ').trim();
      };
      const cleanSeg = (seg, isFirst) => {
        let t = String(seg);
        for (const p of (cfg.stripPrefix || [])) { const r = re(p); if (r) t = t.replace(r, ''); }
        if (isFirst && cfg.dedupFirstSeg) { const r = re(cfg.dedupFirstSeg); if (r) t = t.replace(r, '$1'); }
        for (const p of (cfg.stripSuffix || [])) { const r = re(p, 'i'); if (r) t = t.replace(r, ''); }
        for (const p of (cfg.stripAny || [])) { const r = re(p, 'g'); if (r) t = t.replace(r, ''); }
        for (const p of (cfg.dropAny || [])) { const r = re(p, 'g'); if (r) t = t.replace(r, ' '); }
        return stripMeta(t);
      };
      const metaOnly = re(cfg.metaOnly);
      const sep = String(cfg.segSep || '·');
      const segs = s0.split(sep).map((s) => s.trim()).filter(Boolean)
        .map((s, i) => cleanSeg(s, i === 0))
        .filter((s) => s && !(cfg.dropSegEq || []).includes(s) && !(metaOnly && metaOnly.test(s)));
      const out = [];
      for (const s of segs) if (!out.length || out[out.length - 1] !== s) out.push(s);
      return out.join(' ' + sep + ' ').slice(0, Number(cfg.maxLen) || 120);
    } catch (e) { return ''; }
  }
  try { globalThis.__cfTitleCleanRaw = dataTitleClean; } catch (e) {}   /* 测试钩子 */

  /** detail 解释器：按数据里的 path/query 规则判断"是不是内页" */
  function capsDetail(url, cfg) {
    const out = { isDetail: false, id: '', reason: '' };
    if (!cfg) return out;
    try {
      const u = new URL(String(url || ''));
      const minLen = Number(cfg.minLen) || 6;
      for (const re of (cfg.path || [])) {
        const m = new RegExp(re).exec(u.pathname || '');
        if (m && m[1] && m[1].length >= minLen) { out.isDetail = true; out.id = m[1]; out.reason = 'data:path'; return out; }
      }
      /* ★ hostPath：短链/特殊主机形态（如 youtu.be/<id>）—— 主机名 + 路径正则，仍是纯数据 */
      for (const hp of Object.keys(cfg.hostPath || {})) {
        try {
          if (u.hostname === hp || u.hostname.endsWith('.' + hp)) {
            const m = new RegExp(cfg.hostPath[hp]).exec(u.pathname || '');
            if (m && m[1] && m[1].length >= minLen) { out.isDetail = true; out.id = m[1]; out.reason = 'data:hostPath:' + hp; return out; }
          }
        } catch (e) {}
      }
      for (const k of (cfg.query || [])) {
        const v = u.searchParams.get(k);
        if (v && v.length >= minLen) { out.isDetail = true; out.id = v; out.reason = 'data:query:' + k; return out; }
      }
      return out;
    } catch (e) { return out; }
  }

  /** active 解释器（MAIN world 执行）：**通用**函数，配置通过 executeScript 的 args 传入（无闭包依赖） */
  const DATA_ACTIVE_FN = (cfg) => {
    const out = { feed: true, id: '', desc: '', dur: 0, src: '', srcPath: '' };
    try {
      const c = cfg || {};
      let pathId = '';
      if (c.pathIdRe) {
        try {
          const pathMatch = String(location.pathname || '').match(new RegExp(c.pathIdRe));
          if (pathMatch) pathId = String(pathMatch[1] || pathMatch[0] || '');
        } catch (e) {}
      }
      out.id = pathId;
      out.titlePrefix = String(c.titlePrefix || '');
      const u = new URL(location.href);
      const q = (k) => u.searchParams.get(k) || '';
      const pickPath = (o, p) => { try { return String(p).split('.').reduce((x, k) => (x == null ? undefined : x[k]), o); } catch (e) { return undefined; } };
      const activeVideoThumb = (video) => {
        if (!video) return '';
        const poster = String(video.poster || '');
        if (poster) return poster;
        try {
          const vr = video.getBoundingClientRect();
          const vw = Number(video.videoWidth) || Number(vr.width) || 0;
          const vh = Number(video.videoHeight) || Number(vr.height) || 0;
          const ratio = vw > 0 && vh > 0 ? vw / vh : 0;
          if (!(ratio > 0)) return '';
          let box = video;
          for (let depth = 0; box && depth < 14; depth++, box = box.parentElement) {
            const candidates = [...box.querySelectorAll('img')].filter((img) => {
              const iw = Number(img.naturalWidth) || 0, ih = Number(img.naturalHeight) || 0;
              if (iw < 100 || ih < 100 || Math.abs(iw / ih - ratio) > Math.max(0.08, ratio * 0.15)) return false;
              const raw = String(img.currentSrc || img.src || '');
              try { if (!/^https?:$/i.test(new URL(raw).protocol)) return false; } catch (e) { return false; }
              const r = img.getBoundingClientRect(), cs = getComputedStyle(img);
              return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0;
            });
            if (candidates.length) {
              candidates.sort((a, b) => (b.naturalWidth * b.naturalHeight) - (a.naturalWidth * a.naturalHeight));
              return String(candidates[0].currentSrc || candidates[0].src || '');
            }
          }
        } catch (e) {}
        return '';
      };
      let id = '';
      for (const s of (c.sources || [])) {
        if (!s) continue;
        if (s.from === 'urlQuery') { const v = q(s.key); if (v) { id = v; break; } }
        else if (s.from === 'urlPath') { try { const m = new RegExp(s.re).exec(u.pathname + u.search); if (m && m[1]) { id = m[1]; break; } } catch (e) {} }
      }
      out.id = id || pathId;
      for (const s of (c.sources || [])) {
        if (!s || s.from !== 'index' || !id) continue;
        let key = id;
        if (s.idFrom && String(s.idFrom).indexOf('urlQuery:') === 0) key = q(String(s.idFrom).slice(9)) || id;
        const idx = window[s.global] || {};
        const it = idx[key];
        if (!it) continue;
        const f = s.fields || {};
        if (f.desc) out.desc = String(pickPath(it, f.desc) || '').trim();
        if (f.durMs) { const ms = Number(pickPath(it, f.durMs)) || 0; if (ms > 0) out.dur = Math.round(ms / 1000); }
        if (f.durSec && !out.dur) { const sec = Number(pickPath(it, f.durSec)) || 0; if (sec > 0) out.dur = sec; }
        break;
      }
      /* ★ from:'video'（Facebook 数据化，2026-10-11）：挑"当前视频"并带回时长与**原始标题文本**。
         挑选顺序：正在播的 → 视口内面积最大的（minSize 门槛）；标题取最近祖先（titleClosest）的
         innerText，**清洗交给面板侧 titleClean DSL**（探针在 MAIN world，拿不到规则）。 */
      for (const s of (c.sources || [])) {
        if (!s || s.from !== 'video') continue;
        try {
          const vids = [...document.querySelectorAll(c.videoSelector || 'video')];
          out.feed = vids.length > 0;
          const minSize = Number(s.minSize) || 80;
          const visible = vids.map((video) => {
            const r = video.getBoundingClientRect();
            const style = getComputedStyle(video);
            const area = Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left))
              * Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
            const hidden = style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0;
            return { video, area: !hidden && r.width >= minSize && r.height >= minSize ? area : 0, playing: !video.paused && video.currentTime > 0 };
          }).filter((entry) => entry.area > 0).sort((a, b) => b.area - a.area);
          const v = (visible.find((entry) => entry.playing) || visible[0] || {}).video || null;
          out.thumb = activeVideoThumb(v);
          if (v && s.thumbMapPath) {
            try {
              const related = pickPath(window, s.thumbMapPath);
              if (Array.isArray(related)) out.thumbMap = related.map((item) => ({
                title: String(item.title || '').replace(/\s+/g, ' ').trim(),
                thumb: String(item.pic || item.cover || '').trim().replace(/^http:/i, 'https:').replace(/^\/\//, 'https://'),
              })).filter((item) => item.title && item.thumb);
            } catch (e) {}
          }
          if (v && !out.thumb && s.thumbPath && out.id) {
            const thumbId = s.thumbIdPath ? String(pickPath(window, s.thumbIdPath) || '') : '';
            if (thumbId === out.id) {
              const pageCover = pickPath(window, s.thumbPath);
              if (typeof pageCover === 'string') out.thumb = pageCover.trim().replace(/^http:/i, 'https:').replace(/^\/\//, 'https://');
            }
          }
          if (v) {
            out.videoWidth = Number(v.videoWidth) || 0;
            out.videoHeight = Number(v.videoHeight) || 0;
            if (isFinite(v.duration) && v.duration > 0) out.dur = Number(v.duration);
            if (s.titleClosest) {
              try {
                const box = v.closest(s.titleClosest) || (s.titleParentFallback ? ((v.closest('div[class]') || {}).parentElement || null) : null);
                const rawT = box ? String(box.innerText || '').replace(/\s+/g, ' ').trim() : '';
                if (rawT) out.desc = rawT;      /* 原始文本（未清洗）→ 面板侧 titleClean 处理 */
              } catch (e) {}
            }
            try { const raw2 = String(v.currentSrc || v.src || ''); if (raw2) { const x2 = new URL(raw2); out.srcPath = x2.host + x2.pathname; out.src = raw2; } } catch (e) {}
          }
          return out;
        } catch (e) {}
      }
      /* ★ from:'fiber'（item ②，2026-10-11）：从 React fiber 里扫"当前条目的 id"。
         容器选择器 / 候选键名 / id 正则 / 跳数上限全来自数据 —— 引擎不认识站点。
         站点为何需要它：TikTok 竖向 feed 的 DOM 里没有 /video/ 链接、URL 也没有 id，
         只有 fiber 的 memoizedProps/memoizedState 里才有 item id。 */
      for (const s of (c.sources || [])) {
        if (!s || s.from !== 'fiber') continue;
        try {
          const cards = [...document.querySelectorAll(s.containerSelector || c.videoSelector || 'video')];
          out.feed = cards.length > 0;          /* 容器是否存在 = 本页是否竖向单条 feed */
          if (!cards.length) return out;
          const idRe = new RegExp(s.idRe || '^\\d{8,}$');
          const keyRe = new RegExp('^(?:' + ((s.idKeys || ['id']).join('|')) + ')$', 'i');
          for (const card of cards) {
            const videoSelector = c.videoSelector || 'video';
            const cv = card.matches(videoSelector) ? card : card.querySelector(videoSelector);
            if (s.playingOnly && (!cv || cv.paused || !(cv.currentTime > 0))) continue;
            const fk = Object.keys(card).find((x) => x.startsWith('__reactFiber$'));
            let node = fk ? card[fk] : null;
            let hops = 0;
            const seenO = new Set();
            const scan = (o) => {
              if (!o || typeof o !== 'object' || seenO.has(o)) return '';
              seenO.add(o);
              for (const kk of Object.keys(o)) {
                if (!keyRe.test(kk)) continue;
                const val = o[kk];
                if (typeof val === 'string' && idRe.test(val)) return val;
              }
              return '';
            };
            /* ★ FIBER_DEEP_ID（2026-10-13，修抖音 modal_id 0 行）：
               实测抖音的 id 在 pendingProps.videoDetail.awemeId（嵌套）→ 现有 scan() 只扫顶层取不到。
               加数据开关 deepId：true 时递归扫 idKeys。缺省 false = 原行为，其它站零影响。 */
            const scanDeepId = (o, depth, seen) => {
              if (!o || typeof o !== "object" || depth > (Number(s.maxIdDepth) || 8) || seen.has(o)) return "";
              seen.add(o);
              for (const kk of Object.keys(o)) {
                if (keyRe.test(kk)) { const vv = o[kk]; if (typeof vv === "string" && idRe.test(vv)) return vv; }
                const v2 = o[kk];
                if (v2 && typeof v2 === "object") { const h2 = scanDeepId(v2, depth + 1, seen); if (h2) return h2; }
              }
              return "";
            };
            const maxHops = Number(s.maxHops) || 30;
            /* ★ fiber 深搜 URL（2026-10-12，为 Instagram Stories）：
               竞品 Video Downloader Web 的 js/instaStory.js 是「从 <video> 的 __reactFiber 上溯，
               读 implementations[].data.hdSrc」——但它**硬编码 6 条兜底路径**（因为它不会搜）。
               这里做**有界深搜**：在 fiber 的 props/state 里找 deepUrlKeys 指定的键，
               值匹配 urlRe 即收（默认只收 http(s)）；键名/正则/深度上限全来自规则数据。
               命中后写 out.fiberUrls（按 hd 优先排序、去重），供面板侧直接成行。 */
            const deepKeys = Array.isArray(s.deepUrlKeys) ? s.deepUrlKeys : null;
            const urlReD = new RegExp(s.urlRe || '^https?://', 'i');
            const found = [];
            const seenU = new Set();
            const deepScan = (o, depth, seen) => {
              if (!o || typeof o !== 'object' || depth > (Number(s.maxDepth) || 12)) return;
              if (seen.has(o)) return;
              seen.add(o);
              if (found.length >= (Number(s.maxUrls) || 8)) return;
              for (const kk of Object.keys(o)) {
                const val = o[kk];
                if (deepKeys.some((dk) => dk.toLowerCase() === kk.toLowerCase()) && typeof val === 'string' && urlReD.test(val)) {
                  if (!seenU.has(val)) { seenU.add(val); found.push({ url: val, key: kk }); }
                  continue;
                }
                if (val && typeof val === 'object') deepScan(val, depth + 1, seen);
              }
            };
            while (node && hops < maxHops) {
              if (deepKeys) {
                const seenD = new Set();
                try { deepScan(node.memoizedProps, 0, seenD); } catch (e) {}
                try { deepScan(node.memoizedState, 0, seenD); } catch (e) {}
              }
              let hit = scan(node.memoizedProps) || scan(node.memoizedState) || scan(node.pendingProps);
              /* FIBER_DEEP_ID：非递归没命中且规则开了 deepId → 递归再扫一遍 */
              if (!hit && s.deepId) {
                try { hit = scanDeepId(node.memoizedProps, 0, new Set()); } catch (e) {}
                if (!hit) { try { hit = scanDeepId(node.memoizedState, 0, new Set()); } catch (e) {} }
                if (!hit) { try { hit = scanDeepId(node.pendingProps, 0, new Set()); } catch (e) {} }
              }
              if (hit) {
                if (!pathId) out.id = hit;
                if (!out.dur && cv && isFinite(cv.duration) && cv.duration > 0) out.dur = Number(cv.duration);
                break;
              }
              node = node.return; hops++;
            }
            if (found.length) {
              /* hd 优先（竞品也是优先 hdSrc） */
              found.sort((a, b) => (/(^|_)hd/i.test(b.key) ? 1 : 0) - (/(^|_)hd/i.test(a.key) ? 1 : 0));
              out.fiberUrls = found;
              if (!out.dur && cv && isFinite(cv.duration) && cv.duration > 0) out.dur = Number(cv.duration);
              if (cv) {
                out.videoWidth = Number(cv.videoWidth) || 0;
                out.videoHeight = Number(cv.videoHeight) || 0;
              }
              if (cv && !out.thumb) out.thumb = activeVideoThumb(cv);
              return out;
            }
          }
          return out;                            /* 有容器但没扫到 id：feed=true, id='' */
        } catch (e) {}
      }
      const v = document.querySelector(c.videoSelector || 'video');
      if (v) {
        if (!out.dur && isFinite(v.duration) && v.duration > 0) out.dur = Number(v.duration);
        try { const raw = String(v.currentSrc || v.src || ''); if (raw) { const x = new URL(raw); out.srcPath = x.host + x.pathname; out.src = raw; } } catch (e) {}
      }
      return out;
    } catch (e) { return out; }
  };

  /** ★ P1/P2 YouTube 数据驱动（2026-10-11，用户：「youtube也加入远程」）：
      **通用**页面元数据探针（MAIN world，无闭包依赖，配置走 executeScript 的 args）。
      替代各站写死的 pageMetaFunc：读哪个全局、字段路径、是否要求标题稳定、轮询节奏全来自数据。
      配置形状（规则 params.pageMeta）：
        { global:'ytInitialPlayerResponse', idPath:'videoDetails.videoId',
          titlePath:'videoDetails.title', durPath:'videoDetails.lengthSeconds',
          thumbPath:'videoDetails.thumbnail.thumbnails', stableTitle:true, pollMs:300, pollMax:40 } */
  const DATA_PAGEMETA_FN = (want, cfg) => {
    const c = cfg || {};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    /* ★ PICK_ARRAY_PATH（2026-10-13，修 TikTok pageMeta title 为空）：
       原来只支持字符串路径（按 "." 分割）—— 而 TikTok 的键名是**字面量** `webapp.video-detail`（含点），
       会被拆成 webapp + video-detail ✗ → titlePath 取不到值（实测 hasPageMeta=true、id ✓ 但 title=""）。
       现在同时支持**数组路径**（含点的键名写成数组元素）；字符串路径行为完全不变（YouTube 零影响）。 */
    const pick = (o, p) => { try {
      const segs = Array.isArray(p) ? p : String(p).split('.');
      return segs.reduce((x, k) => (x == null ? undefined : x[k]), o);
    } catch (e) { return undefined; } };
    return (async () => {
      let prev = '';
      const max = Number(c.pollMax) || 40;
      for (let i = 0; i < max; i++) {
        try {
          const g = window[c.global || 'ytInitialPlayerResponse'];
          const idv = String(pick(g, c.idPath || 'videoDetails.videoId') || '');
          const t = String(pick(g, c.titlePath || 'videoDetails.title') || '');
          if (idv && idv === want && t) {
            if (!c.stableTitle || t === prev) {
              let thumb = '';
              const ths = pick(g, c.thumbPath || 'videoDetails.thumbnail.thumbnails');
              if (Array.isArray(ths) && ths.length) thumb = String((ths[ths.length - 1] || {}).url || '');
              /* ★ PAGEMETA_DUR_FALLBACK：SPA 站内换视频时 ytInitialPlayerResponse 可能先有 title、
                 lengthSeconds 仍为空 → 探针返回 duration=0（实测：同视频原页 221s，切页后 0）。
                 兜底读 <video>.duration（与 DATA_ACTIVE_FN 同源；MAIN world 可直接读）。 */
              let _dur = Number(pick(g, c.durPath || 'videoDetails.lengthSeconds')) || 0;
              if (!_dur) {
                try {
                  const _v = document.querySelector(c.videoSelector || 'video');
                  if (_v && isFinite(_v.duration) && _v.duration > 0) _dur = Math.round(_v.duration);
                } catch (e) {}
              }
              return { videoId: idv, title: t, duration: _dur, thumb: thumb };
            }
            prev = t;
          } else { prev = ''; }
        } catch (e) {}
        await sleep(Number(c.pollMs) || 300);
      }
      return null;
    })();
  };

  /** panel 解释器：按 currentBy 顺序找"当前视频那一行"（配置里写匹配键顺序，引擎不认识站点） */
  function _findCurrentRow(cfg, arr, c) {
    const keys = (cfg && cfg.currentBy) || ['desc', 'durSec', 'srcPath', 'id'];
    const wantDesc = _normKey(c && c.desc);
    const wantDur = Number(c && c.dur) || 0;
    const wantSrc = String((c && c.src) || '');
    const wantId = String((c && c.activeId) || '');
    const polOf = (m) => { try { return JSON.stringify((m && m.playlist) || ''); } catch (e) { return ''; } };
    for (const k of keys) {
      /* ★ siteRow：站点规则行（hash 以 site: 开头）—— 详情页优先用它（TikTok 原语义） */
      if (k === 'siteRow') { const hit = arr.find((m) => String((m && m.hash) || '').startsWith('site:')); if (hit) return hit; }
      /* ★ feedHash：按"当前条目 id"的 feed 媒体 hash 精确命中（TikTok 竖向 feed 原语义） */
      if (k === 'feedHash' && wantId) {
        const want = _feedHashOf(cfg && cfg.feedHashPrefix, wantId);
        const hit = arr.find((m) => String((m && m.hash) || '') === want);
        if (hit) return hit;
      }
      if (k === 'desc' && wantDesc) {
        let hit = arr.find((m) => _normKey(m && m.title) === wantDesc);
        if (!hit) { const head = wantDesc.slice(0, 12); hit = arr.find((m) => { const tt = _normKey(m && m.title); return tt.length > 4 && (tt.indexOf(head) >= 0 || wantDesc.indexOf(tt.slice(0, 12)) >= 0); }); }
        if (hit) return hit;
      }
      if (k === 'durSec' && wantDur > 0) {
        const hit = arr.find((m) => { const d = Number(m && m.duration) || 0; return d > 0 && Math.abs(d - wantDur) <= 2; });
        if (hit) return hit;
      }
      if (k === 'srcPath' && wantSrc) { const hit = arr.find((m) => polOf(m).indexOf(wantSrc) >= 0); if (hit) return hit; }
      if (k === 'id' && wantId) { const hit = arr.find((m) => polOf(m).indexOf(wantId) >= 0 || String((m && m.url) || '').indexOf(wantId) >= 0 || String((m && m.title) || '').includes(wantId)); if (hit) return hit; }
    }
    return null;
  }
  function dataPanelFilter(cfg, list, ctx) {
    const c = ctx || {};
    const mode = String((cfg && cfg.mode) || '');
    if (!mode) return null;
    const arr = Array.isArray(list) ? list : [];
    /* ★ LIST_PAGE_NO_CAPTURE（2026-10-11，用户：「抖音和 tiktok 的主页列表不要抓取视频」＋
       「列表页是用户列表页和首页，不是推荐页」）：
       规则声明 listPath（列表/网格页 URL 正则）→ 这些页**一律不列**。
       与 notDetail:'single' 的区别：notDetail 是"非内页就不列"（连首页推荐流也清），
       listPath 是**点名**这些列表页不列 → 首页推荐流仍可跟随当前条目（用户要的正是这个区分）。
       实测：TikTok /explore 撤掉 passthroughPath 后仍铺 25~49 行（它没有 notDetail、
       且 needsActiveWhen:'feed' 对 /explore 不生效）→ 只有点名式 listPath 能拦住。 */
    /* ⚠️ 必须加 !c.isDetail：实测 listPath:'/explore|/@[^/]+' 会让**详情页**
       （/@user/video/123 也含 /@user）被判成列表页 → 详情页被清空（verify-tt-contract B 段 rows=0）。
       语义上详情页永远不算列表页 —— 这个前提比"把正则写得多巧"可靠得多。 */
    if (cfg.listPath && !c.isDetail) { try { if (new RegExp(cfg.listPath).test(String(c.url || ''))) return { list: [] }; } catch (e) {} }
    /* ★ INNER_GROW_ALL_MODES ①（2026-10-13，用户：「所有内页，都要按照换视频就增长的规律」）：
       原来 mode:'single' 是**无条件** {list:[]} —— 连内页也一条不列（实测 Instagram 内页恒 0 行），
       而数据注释的本意是"竖向 feed 收敛为当前这一条"（收敛 ≠ 不列）。
       现在：非内页仍一律不列；内页往下走 accumulate 分支 → 当前条置顶 + 滚过的行累积（换视频 +1 行）。 */
    if (mode === 'single' && !c.isDetail) return { list: [] };
    if (mode === 'grid') return null;             /* 网格页：按原样累积 */
    /* ★ pickByDuration（Facebook 数据化）：按"当前视频时长"从**分支前的原始池**里挑当前那条。
       判据（全来自数据）：时长 ±durTolSec、必须有可用档位（requireTiers）、
       按 type 排名 + 档位数加权、同分取更晚入库的（= 最新滚到的）；标题为空或是站点占位标题时用探针标题。 */
    if (mode === 'pickByDuration') {
      const holdSeen = () => {
        const list = cfg.keepSeen === false ? [] : _dedupeByHash(c.seen);
        return { list, seen: list };
      };
      const want = Number(c.dur) || 0;
      if (!want) return cfg.requireCurrent === true ? holdSeen() : null;                       /* 没有探针时长 → 不干预（原 FB 语义） */
      const tol = Number(cfg.durTolSec) || 0.6;
      const pool = (cfg.usePool !== false && Array.isArray(c.pool) && c.pool.length) ? c.pool : arr;
      if (cfg.relatedThumbs === true && Array.isArray(c.thumbMap)) {
        const normTitle = (v) => String(v || '').replace(/\s+/g, ' ').trim();
        const byTitle = new Map(c.thumbMap.filter((x) => x && x.title && x.thumb).map((x) => [normTitle(x.title), String(x.thumb)]));
        for (const m of new Set([...pool, ...arr, ...(Array.isArray(c.seen) ? c.seen : [])])) {
          if (m && !m.thumbnail) { const cover = byTitle.get(normTitle(m.title)); if (cover) m.thumbnail = cover; }
        }
      }
      const tiersOf = (m) => ((m && m.playlist) || []).filter((p) => {
        const av = p && (p.av || p);
        return !!(p && (p.video || p.audio || (av && (av.video || av.audio))));
      }).length;
      const rankMap = cfg.rankByType || {};
      const rankOf = (m) => { const v = rankMap[String((m && m.type) || '')]; return (v == null) ? (Number(rankMap._default) || 1) : Number(v); };
      const tw = Number(cfg.tiersWeight) || 10;
      let cur = null;
      for (const m of pool) {
        if (Array.isArray(cfg.types) && !cfg.types.includes(String((m && m.type) || ''))) continue;
        const md = Number(m && m.duration) || 0;
        if (!(md > 0 && Math.abs(md - want) <= tol)) continue;
        if (cfg.requireTiers !== false && !tiersOf(m)) continue;
        if (!cur) { cur = m; continue; }
        const a = rankOf(m) * 1000 + tiersOf(m) * tw;
        const b = rankOf(cur) * 1000 + tiersOf(cur) * tw;
        if (a >= b) cur = m;
      }
      if (!cur) return cfg.requireCurrent === true ? holdSeen() : null;
      /* SITE_AUDIO_METADATA_MERGE: pickByDuration chooses the matching sniffed pool row,
         which can replace the richer page-rule row. Reattach only the matching DASH
         audio bitrate so the merged-file estimate survives that selection. */
      try {
        const siteTiers = arr.flatMap((m) => Array.isArray(m && m.playlist) ? m.playlist : [])
          .filter((p) => p && p.audio && Number(p.audioBw) > 0);
        if (siteTiers.length) for (const p of (cur.playlist || [])) {
          if (!p || !p.audio || !p.video) continue;
          const match = siteTiers.find((s) => Number(s.h) === Number(p.h)
            && Number(s.bw) > 0 && Number(p.bw) > 0
            && Math.abs(Number(s.bw) - Number(p.bw)) <= Math.max(1000, Number(p.bw) * 0.02));
          if (match) p.audioBw = Number(match.audioBw) || 0;
        }
      } catch (e) {}
      const previous = (c.seen || []).find((m) => m && m.hash === cur.hash);
      const previousTitle = cfg.requireCurrent === true && previous ? String(previous.title || "") : "";
      if (cfg.usePageThumb === true && c.thumb) {
        // SPA 的封面可能先于播放器更新；已捕获的视频保留自己的封面。
        const previousThumb = previous && previous.thumbnail;
        cur.thumbnail = previousThumb || (cfg.activeThumbFirst === true ? String(c.thumb) : cur.thumbnail || String(c.thumb));
      }
      const tf = cfg.titleFallback;
      if (tf) {
        const wantT = String(c.probeTitle || '').trim();
        const t = String((cur && cur.title) || '');
        let need = false;
        if (tf.whenEmpty !== false && !t) need = true;
        if (!need && tf.whenRe) { try { need = new RegExp(tf.whenRe, 'i').test(t); } catch (e) {} }
        if (need && wantT) { try { cur.title = wantT; } catch (e) {} }
      }
      /* ★ INNER_GROW_ALL_MODES ②：原来只回 [cur] 且**不回传 seen** → 累积集永远为空 →
         内页换视频永远只有 1 行（x.com / facebook 的数据路径都走这里）。
         现在按 keepSeen（默认 true）把滚过的行并回，并回传 seen 供下一 tick 继续累积。 */
      if (previousTitle) cur.title = previousTitle;
      const _seenP = (cfg.keepSeen === false) ? [] : _dedupeByHash(c.seen);
      const _mergedP = _dedupeByHash([cur, ..._seenP]);
      return { list: _mergedP, hit: true, seen: _mergedP };
    }
    /* single 模式在内页时走同一条累积语义（见上面的 INNER_GROW_ALL_MODES ①） */
    if (mode !== 'accumulate' && mode !== 'single') return null;
    /* ★ passthroughPath（item ②）：网格浏览页放行 —— 返回 null = 本策略不处理，按原样累积。
       数据里写 passthroughPath: '/explore(/|$)' 即可（TikTok 网格页语义）。 */
    if (cfg.passthroughPath) {
      try { if (new RegExp(cfg.passthroughPath).test(String(c.url || ''))) return null; } catch (e) {}
    }
    /* ★ notDetail:'single' = 非内页（列表/主页）一律不列 —— 抖音主页语义，纯数据表达 */
    if (String(cfg.notDetail || '') === 'single' && !c.isDetail) return { list: [] };
    const seen = (cfg && cfg.keepSeen === false) ? [] : _dedupeByHash(c.seen);
    /* 详情页可用另一套匹配键顺序（TikTok：详情页优先站点规则行 site:…） */
    const cfgEff = (c.isDetail && Array.isArray(cfg.currentByDetail))
      ? Object.assign({}, cfg, { currentBy: cfg.currentByDetail })
      : cfg;
    const cur = _findCurrentRow(cfgEff, arr, c);
    /* ★ ACCUMULATE_NEW（2026-10-11 修「内页滚动只留两三条」）：
       原来累积集只由"过滤后的输出"构成（[cur, ...seen]）→ seen 永远不吸收本轮输入 arr →
       面板恒为 1~2 行（实测 TikTok 内页滚动十几个：dataPanel.before=26 → after=2，
       注入索引其实已有 24 条、feed 也已发出 24 条，全被这一步丢掉）。
       现在：数据声明 accumulateNew:true 且**当前是内页**时，把本轮输入 arr 一并并进累积集。
       只在 isDetail 生效 —— feed 页必须保持单条语义（否则"一出来就几十个"）。 */
    const _accNew = (cfg.accumulateNew === true && c.isDetail) ? arr : [];
    if (cur) {
      try { cur.discovery_timestamp_ms = Date.now(); cur.ts = Date.now(); } catch (e) {}
      const merged = _dedupeByHash([cur, ..._accNew, ...seen]);
      return { list: merged, hit: true, seen: merged };
    }
    if (seen.length || _accNew.length) {
      let merged = _dedupeByHash([..._accNew, ...seen]);
      /* ★ PIN_CURRENT_FIRST（2026-10-11）：cur 没找到（site: 行还没到 / feedHash 未命中）时，
         退一步按**探针时长**把"当前在播"那条提到首位 —— 否则首行会是相关视频，
         违反"当前视频保留在最前"（verify-tt-contract B 段就是查首行；实测改前 row dur=57s / 页面 14.8s）。
         容差 ±3s 与测试同口径。 */
      const _want = Number(c.dur) || 0;
      let _pinned = false;
      if (_want > 0) {
        const _i = merged.findIndex((m) => { const d = Number(m && m.duration) || 0; return d > 0 && Math.abs(d - _want) <= 3; });
        if (_i >= 0) { _pinned = true; if (_i > 0) merged = [merged[_i], ...merged.slice(0, _i), ...merged.slice(_i + 1)]; }
      }
      /* 注：曾试过"当前视频还没到就先不铺相关视频"（HOLD_UNTIL_CURRENT），但实测该页
         activeSrc=null → c.dur=0 → 判不出"当前" → 会误藏相关视频，已撤掉。
         现在：找得到当前行就置顶，找不到就按原样累积（相关视频照常可见）。 */
      return { list: merged, seen: merged };
    }
    return { list: [] };
  }

  /** needsActive：平台钩子 → 数据 detail → 数据 panel.mode（逐级兜底） */
  function needsActiveOf(url, pol, caps) {
    try {
      if (pol && typeof pol.needsActive === 'function') return !!pol.needsActive(url);
      const panel = caps && caps.panel;
      /* ★ needsActivePath（Facebook 数据化）：按 URL 正则判"要不要探针"（FB = /reel|watch|videos/ 或 fb.watch） */
      if (panel && panel.needsActivePath) {
        let ok = false;
        try { ok = new RegExp(panel.needsActivePath, panel.needsActivePathFlags || '').test(String(url || '')); } catch (e) {}
        if (ok && panel.needsActiveHost) { try { ok = new RegExp(panel.needsActiveHost, panel.needsActiveHostFlags || '').test(String(url || '')); } catch (e) { ok = false; } }
        return ok;
      }
      const isDet = !!(caps && caps.detail && capsDetail(url, caps.detail).isDetail);
      /* ★ needsActiveWhen:'feed'（item ②）：只有"非内页、且不是放行页"才需要探针 ——
         TikTok 语义（详情页交站点规则、网格页按原样累积，两者都不要探针门控）。 */
      if (panel && String(panel.needsActiveWhen || '') === 'feed') {
        if (isDet) return false;
        if (panel.passthroughPath) { try { if (new RegExp(panel.passthroughPath).test(String(url || ''))) return false; } catch (e) {} }
        return true;
      }
      if (isDet) return true;
      if (panel && /^(accumulate|single)$/.test(String(panel.mode || ''))) return true;
      return false;
    } catch (e) { return false; }
  }

  /** 目标页 MAIN world 探针：当前条目 id（TikTok 竖向单条 feed 用） */
  function probeTtFeed(tabId, url) {
    if (tabId == null) return Promise.resolve(null);
    const pol = _polOf(url);
    /* ★ P1 数据驱动：平台没有 activeProbe 钩子时，用能力表 caps.active 配置驱动**通用探针**
       （DATA_ACTIVE_FN 无闭包依赖，配置经 executeScript 的 args 传入）→ 站点适配纯数据。 */
    const cfg = (state.caps && state.caps.active) || null;
    const useData = !(pol && typeof pol.activeProbe === 'function') && !!(cfg && Array.isArray(cfg.sources) && cfg.sources.length);
    if (!useData && !(pol && typeof pol.activeProbe === 'function')) return Promise.resolve(null);
    try {
      const req = useData
        ? { target: { tabId }, world: 'MAIN', func: DATA_ACTIVE_FN, args: [cfg] }
        : { target: { tabId }, world: 'MAIN', func: pol.activeProbe };
      try { globalThis.__cfActiveSrc = useData ? 'data' : 'platform'; } catch (e) {}
      return chrome.scripting.executeScript(req)
        .then((res) => { const out = (res && res[0] && res[0].result) || null; if (out) out.at = Date.now(); return out; })
        .catch(() => null);
    } catch (e) { return Promise.resolve(null); }
  }

  /** 平台策略统一入口：碎片行过滤 + 单条 feed 收敛。返回 { list, hit?, tabId? }
   *  ★ P2′ 显式契约（2026-10-10）：平台策略只读下面这个 ctx ——
   *    { url, siteKey, caps, feed, probed, needsActive, id, dur, tabId, lastHit, seen, pool }
   *    · siteKey：当前页面的注册域（站点隔离用，策略可据此做站点分支而不必自己解析 URL）
   *    · caps：该站的**能力表**（规则 params，如 sniffBlock / renderMode）——数据驱动的站点差异
   *    · pool：分支前的原始媒体池（FB 用它按当前时长从池里选行）
   *  声明式兜底：站点能力表可写 renderMode: 'single'（竖向单条流）→ 探针没回来时先空态，
   *  等价于平台钩子 needsActive，供**新平台纯数据接入**（钩子存在时以钩子为准，保持兼容）。 */
  /* ★ AUTO_DETAIL（2026-10-11，用户：「你写一个自动判断内页的东西」）：
     自动判断当前页是否「某个具体视频的内页」（详情页/弹层），**不写死任何站点名**。
     证据（任一成立即内页）：
       ① 通用"视频 id 槽位"—— path: /video/<id> /watch /shorts /v /reel /status /p /clip /embed /player…
          query: modal_id / vid / v / video_id / aweme_id / item_id / clip_id / id…（值需 ≥6 位 id 形态）；
       ② 平台显式声明 pol.isDetailUrl（有特殊形态的站点用它覆盖）；
       ③ 页面侧信号：URL 带 id 且页面存在 <video>（弱证据，补充）。
     返回 { isDetail, id, reason }；异常一律返回"非内页"，绝不影响主流程。 */
  const _DETAIL_PATH_RE = /\/(?:video|videos|watch|shorts|v|reel|reels|status|p|pin|clip|embed|player|movie|episode|comments|post|posts|photo|story|stories|thread|threads|tv)\/([A-Za-z0-9_-]{5,})/i;
  const _DETAIL_Q_KEYS = ['modal_id', 'vid', 'v', 'video_id', 'videoid', 'aweme_id', 'item_id', 'itemid', 'clip_id', 'id'];
  function autoDetailInfo(url, pol, caps) {
    const out = { isDetail: false, id: '', reason: '' };
    try {
      const s = String(url || '');
      if (!s) return out;
      if (pol && typeof pol.isDetailUrl === 'function') {
        try { if (pol.isDetailUrl(s)) { out.isDetail = true; out.reason = 'platform'; } } catch (e) {}
      }
      /* Exclusive site grammar makes negative matches authoritative too. */
      if (!out.isDetail && caps && caps.detail) {
        const d = capsDetail(s, caps.detail);
        if (d.isDetail) { out.isDetail = true; out.id = d.id; out.reason = d.reason; }
        else if (caps.detail.exclusive === true) return out;
      }
      const u = new URL(s);
      const pm = _DETAIL_PATH_RE.exec(u.pathname || '');
      if (pm && pm[1]) { out.isDetail = true; out.id = out.id || pm[1]; out.reason = out.reason || ('path:' + pm[0].split('/')[1]); }
      if (!out.isDetail) {
        for (const k of _DETAIL_Q_KEYS) {
          const v = u.searchParams.get(k);
          if (v && /^[A-Za-z0-9_-]{6,}$/.test(v)) { out.isDetail = true; out.id = out.id || v; out.reason = out.reason || ('query:' + k); break; }
        }
      }
      return out;
    } catch (e) { return out; }
  }
  try { globalThis.__cfAutoDetail = autoDetailInfo; } catch (e) {}   /* 测试钩子 */

  function applyPlatformList(list, ctx) {
    const c = ctx || {};
    const pol = _polOf(c.url);
    const caps = c.caps || null;
    let out = list;
    if (pol && typeof pol.dropFragments === 'function') {
      try { out = pol.dropFragments(out, Number(c.pageDur) || 0); } catch (e) {}
    } else if (caps && caps.fragments) {
      /* ★ 数据驱动碎片过滤（2026-10-11）：平台没有 dropFragments 钩子时，用规则 params.fragments 驱动。
         实现已抽成 dataFragments（与测试钩子 __cfFragRaw 同一份代码，避免两处漂移）。 */
      out = dataFragments(out, Number(c.pageDur) || 0, caps.fragments);
    }
    /* ★ ACCUMULATE_ALL（2026-10-11，用户：「进入只有一条，滚动一条就增加一条放到最前」→ 应用到**所有平台**）：
       对「需要当前条目的页」（单条 feed 页）统一套一层累积：list = [当前行…, …seen(滚过的)]，
       按 hash 去重、新的在最前。这样 TikTok / 抖音 / bilibili / YouTube / Facebook… 都具备同一行为，
       而各平台文件仍各自独立（改一个平台不影响别的 —— 用户最初的硬要求）。
       判据 = pol.needsActive(url) 为真，或能力表声明 renderMode:'single'；
       **详情页与网格页天然不满足**，不会被误累积。 */
    /* ★ 统一走 needsActiveOf（item ②）：这样"数据声明 needsActiveWhen:'feed' + passthroughPath"
       的站点，在网格页不会被误累积。 */
    const _needCur = (() => {
      try {
        if (needsActiveOf(c.url, pol, caps)) return true;
        if (caps && caps.renderMode === 'single') return true;
        return false;
      } catch (e) { return false; }
    })();
    const _accum = (cur) => {
      if (!_needCur) return { list: cur, seen: null };
      const seen = Array.isArray(c.seen) ? c.seen : [];
      const s = new Set(); const merged = [];
      for (const m of [...(cur || []), ...seen]) {
        const h = String((m && m.hash) || ''); if (!h || s.has(h)) continue; s.add(h); merged.push(m);
      }
      return { list: merged, seen: merged };
    };
    if (pol && typeof pol.singleFilter === 'function') {
      try {
        const r = pol.singleFilter(out, { url: c.url, feed: !!c.feed, probed: !!c.probed, needsActive: !!c.needsActive, id: c.activeId || '', dur: Number(c.dur) || 0, tabId: c.tabId, lastHit: state.ttHit, seen: c.seen || [], pool: c.pool || null, siteKey: _regDom(_hostOf(c.url)), caps: caps });
        /* ★ 空数组也要接受（TT_SINGLE_PENDING）："竖向单条页但还没拿到当前条目"的正确表现是空（读取中），
           以前要求 r.list.length 为真 → 空结果被当成"策略不处理" → 回落到整表几十行。 */
        if (r && Array.isArray(r.list)) {
          try { globalThis.__cfTtSingle = { id: c.activeId, before: list.length, after: r.list.length, at: Date.now() }; } catch (e) {}
          const _a = _accum(r.list);
          return { list: _a.list, hit: !!r.hit, tabId: c.tabId, seen: r.seen || _a.seen };
        }
      } catch (e) {}
    }
    /* ★ P1 数据驱动：平台**没有** singleFilter 钩子时，用能力表 caps.panel 配置驱动选行/累积。
       站点适配因此可以纯数据（规则 JSON）完成，扩展不需要改代码、也不需要发版。 */
    if (!(pol && typeof pol.singleFilter === 'function') && caps && caps.panel) {
      try {
        const _dp = dataPanelFilter(caps.panel, out, {
          url: c.url, probed: !!c.probed, feed: !!c.feed, seen: c.seen || [],
          desc: c.desc || '', dur: Number(c.dur) || 0, src: c.src || '', activeId: c.activeId || '',
          pool: c.pool || null,
          thumb: c.thumb || '',                                  /* ★ pickByDuration 需要"分支前原始池" */
          /* 探针标题：desc（TikTok 的 caption）优先，其次 activeId（FB 走 id 通道传 caption）；
             有 titleClean 数据时**先按数据清洗**（探针在 MAIN world 拿不到规则，故清洗放面板侧）。 */
          probeTitle: (caps && caps.titleClean)
            ? dataTitleClean(String(c.desc || c.activeId || ''), caps.titleClean)
            : String(c.desc || c.activeId || ''),
          isDetail: autoDetailInfo(c.url, pol, caps).isDetail,   /* ★ 数据 notDetail 判据需要 */
        });
        if (_dp && Array.isArray(_dp.list)) {
          try { globalThis.__cfDataPanel = { mode: String(caps.panel.mode || ''), before: out.length, after: _dp.list.length, at: Date.now() }; } catch (e) {}
          /* ★ 与平台钩子分支**同名**的诊断字段：既有测试（verify-tt-single 等）读 __cfTtSingle 数探针命中数。
             数据驱动路径不写它 → 那些测试会因为「字段不存在」而**假红**（A/B 实测：改前 hits=4、改后 hits=0，
             而行为断言全绿）。src:'data' 用于区分走的是哪条路径。 */
          try { globalThis.__cfTtSingle = { id: c.activeId, before: out.length, after: _dp.list.length, at: Date.now(), src: 'data' }; } catch (e) {}
          const _a = _accum(_dp.list);
          return { list: _a.list, hit: !!_dp.hit, tabId: c.tabId, seen: _dp.seen || _a.seen };
        }
      } catch (e) {}
    }
    /* ★ TT_FEED_FIRST_FRAME（用户：「一出来就几十个」）：feed 页在**探针还没回来**的首帧也不铺整表。
       needsActive(url) 为真 = 这个页面必须先知道"当前条目"才能渲染单条语义；
       探针最多晚一个 tick，期间显示空态可接受，铺几十行不可接受。
       P2′：平台钩子缺失时，用能力表的 renderMode:'single' 得到同样语义（数据驱动接入）。 */
    const _declaredSingle = !!(caps && caps.renderMode === 'single');
    /* ★ NO_PROBE_NO_EMPTY（2026-10-11，抖音内页实测）：空判只对**声明了 activeProbe 的平台**生效。
       抖音没有 activeProbe → ctx.probed 恒为 false → 一旦声明 needsActive，下面就会**永远返回空**
       （实测：站点规则已给出 siteItems=20 / matched=true，却被清成 tick.outLen=0、面板 rows=0）。
       有探针的平台（TikTok/Facebook）行为不变。 */
    const _hasProbe = !!(pol && typeof pol.activeProbe === 'function') || !!(caps && caps.active && Array.isArray(caps.active.sources) && caps.active.sources.length);
    if (_hasProbe) {
      try {
        const need = needsActiveOf(c.url, pol, caps) || _declaredSingle;
        if (!c.probed && need) return { list: [] };
      } catch (e) {}
    }
    const _a2 = _accum(out);
    return { list: _a2.list, seen: _a2.seen };
  }

  /** 兼容旧调用名（测试钩子 __cfYtFrag 现在由 platforms/youtube.js 暴露） */
  function dropYtPageFragments(list, pageDurArg, url) {
    const pol = _polOf(url) || _ytPol();
    if (!pol || typeof pol.dropFragments !== 'function') return list;
    return pol.dropFragments(list, Number(pageDurArg) || Number(state.pageMeta && state.pageMeta.duration) || 0);
  }


  function dropEmptyShells(media) {
    /* 空壳过滤：上游有时会塞进「既没 playlist 也没 master_url」的媒体
       （实测 `type: 'm3u8'` 的条目 master_url 为空），那是什么都不能下载的东西，
       必须丢掉，否则面板会列出几行没法用的条目。
       （2026-10-01 曾在这里加过「合成单档」的兜底，想法是给无 playlist 但有
         master_url 的媒体造一档。已移除，两个原因：
           ① 对实际问题无效 —— 那条 m3u8 的 master_url 本来就是空的，没东西可合成；
           ② 破坏了空壳丢弃 —— verify-shells 从 5/5 掉到 3/5，
              面板会列出 4 行 `[object Object]`。
         「面板空白」的真正原因在上游没产出可用媒体，不在这里。） */
    /* ★ RANGE_SEGMENT_HIDE（2026-10-10 实测，用户截图 255 行碎流）：
       SW 已拒收 bytestart/byteend 字节段（main-v2.js RANGE_SEGMENT_EXCLUDE），
       但**已入库的旧分片**还在 discovered 里 —— 面板层再挡一道，立刻清净。
       实测形态：…fbcdn.net/o1/v/t2/…mp4?…&bytestart=944&byteend=294170（Reels 流预加载分段）。 */
    const isRangeSegment = (m) => {
      try {
        return (m.playlist || []).some((p) => {
          const av = p.av || p;
          const u = String(av.video || p.video || '');
          return /[?&]bytestart=\d+/i.test(u) && /[?&]byteend=\d+/i.test(u);
        });
      } catch (e) { return false; }
    };
    /* ★ MANIFEST_TIER_SYNTH（2026-10-10，facebook Reels 实测）：
       injected/clipforge-generic-hls.js 的 mpd/m3u8 清单媒体**故意传空 playlist**
       （解析由下载端负责，见该文件 handleMpd 注释「空 playlist 即可，解析由扩展负责」），
       但空 playlist 会被下面的 usable() 当空壳丢掉 —— 真流（实测 6 条 mpd_playlist）
       一条不显示，面板反而只剩嗅探垃圾。这里只对「清单型 + 真 master_url 字符串」
       合成一档（下载走 master_url 解析）。
       注意与 2026-10-01 被撤销的通用兜底的区别：那次对**一切**无 playlist 媒体合成，
       master_url 是对象时造出 [object Object] 行（verify-shells 5/5→3/5）；
       本条限定清单型且 master_url 必须是 http(s) 字符串，对象/空值直接跳过。 */
    for (const m of media) {
      try {
        const t = String((m && m.type) || '');
        const mu = String((m && m.masterUrl) || '');
        if ((t === 'mpd_playlist' || t === 'm3u8_playlist')
            && (!m.playlist || !m.playlist.length) && /^https?:\/\//i.test(mu)) {
          m.playlist = [{
            h: null, w: null, bw: 0, demuxer: t === 'mpd_playlist' ? 'mp4' : 'm3u8',
            video: mu, audio: '', contentLength: 0, audioSize: 0, audioOnly: false,
          }];
        }
      } catch (e) {}
    }
    /* SNIFF_SKIP_SITE_ASSET：站点自带的 UI 资源不是可下载媒体。
       实测 TikTok：/obj/…/tiktok/webapp-desktop/playback1.mp4 是页面装饰视频，
       被嗅探收进来后，面板选中它 → 下载「成功」但内容完全不对（193KB）。 */
    const SITE_ASSET_RE = /\/(obj|static|assets|rsrc)\//i;
    /* ★ SITE_STRUCT_RE（P1′）：**通用**结构特征（不含任何站点名）—— 站点 UI 装饰资源的路径形态。
       真正的站点特征（douyin-pc-web / uuu_265.mp4 / effecttos / playback1.mp4）已搬到
       规则表的 `params.sniffBlock`，由 state.caps 提供 → 改一站只改一条数据。 */
    const SITE_STRUCT_RE = /(webapp[-_]?(desktop|main)|\/desktop\/|\/player\/|playback\d*\.mp4|uuu_\d+\.mp4)/i;
    const _sniffBlockRes = () => {
      try { return ((state.caps && state.caps.sniffBlock) || []).map((s) => new RegExp(s, 'i')); } catch (e) { return []; }
    };
    const isSiteAsset = (m) => {
      try {
        const p0 = (m.playlist || [])[0] || {};
        const av = p0.av || p0;
        const u = String(av.video || av.audio || m.masterUrl || "");
        if (!u) return false;
        if (!SITE_ASSET_RE.test(u)) return false;         // 必须同时是站点资源路径（避免误伤 CDN 正片）
        if (SITE_STRUCT_RE.test(u)) return true;          // 通用结构特征
        return _sniffBlockRes().some((re) => re.test(u)); // 站点能力表（规则数据）
      } catch (e) { return false; }
    };
    const usable = (m) => {
      if (!m.playlist || !m.playlist.length) return false;
      /* ★ AV_VIDEO_USABLE（实测）：URL 也可能在**条目级 av.video/av.audio** 里
         （SW 的 buildMedia 就是这么存的；feed 媒体尤其如此）。
         原来只认 p.video/p.audio → 这些媒体被当成"空壳"整批过滤 →
         面板空、rows=0（实测 mediaLen=6 却 listLen=0）。这里只**放宽**判定。 */
      return m.playlist.some((p) => {
        if (!p) return false;
        const v = p.video || p.audio || (p.av && (p.av.video || p.av.audio));
        return !!v && String(v).length > 8;
      });
    };
    /* ★ FEED_ALWAYS_KEEP（实测）：TikTok 首页 feed 媒体来自 item_list JSON、URL 已核验，
       不是页面预播碎片 —— 但会被下面的 usable()/站点资源过滤滤掉（实测 17 条只剩 1 条），
       而 tick 的签名含 list 的 hash 列表 → list 恒定 → 守卫提前 return →
       「滚动出新视频也不显示」（mediaDbg.at 三轮不变）。这里对 page_feed 直接保留。 */
    const kept = media.filter((m) => !isRangeSegment(m) && (usable(m) || String((m && m.type) || '') === 'page_feed'));
    try { if (globalThis.__cfPipe2) globalThis.__cfPipe2.kept = kept.length; } catch (e) {}
    /* SNIFF_SKIP_SITE_ASSET：可用的里面再剔掉站点自带资源 */
    const noAsset = kept.filter((m) => !isSiteAsset(m));
    try { if (globalThis.__cfPipe2) globalThis.__cfPipe2.noAsset = noAsset.length; } catch (e) {}
    if (noAsset.length) return { list: noAsset, allShells: false };
    /* ★ ALL_SITE_ASSET（2026-10-09 实测）：可用媒体**全是**站点装饰资源时，不能当视频列出来。
       实测抖音视频页只嗅到一条时，它就是 lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/
       uuu_265.mp4（199KB，页面 UI 动画）—— 面板会显示成「MP4 · 0.2 MB」一行，用户点了下不到东西。
       这里返回空 + allShells=true，让面板显示说明性空态（真流到达后自然会再渲染出真行）。 */
    if (kept.length) return { list: [], allShells: true, shells: kept.length, allSiteAsset: true };
    return { list: [], allShells: media.length > 0, shells: media.length };
  }

  function tick() {
    // 先定范围（只显示一个标签页，杜绝跨站点残留），再取数据。
    // 顺序不能反：pickTab 要用 readMedia 的 ts 找「最近有媒体的那个页」。
    return mediaScope().then(async (scope) => {
      let media = await readMedia(scope.live);
      try { globalThis.__cfTickStart = Date.now(); } catch (e) {}
      try { const _p = (globalThis.__cfPipe = globalThis.__cfPipe || {}); _p.readMedia = (media || []).length; _p.rmId = globalThis.__cfRmId; _p.at = Date.now(); } catch (e) {}
      const target = pickTab(media, scope);
      // 站点规则的目标页：活动页是网页就用它，否则用上面挑出的标签页
      const tab = scope.tab && /^https?:/i.test(scope.tab.url || '') ? scope.tab : target;
      // ★ P0′：不再用「最近访问过的 http 页」兜底（那会显示别的站）——只认**探活确认**的页面
      const focusTab = tab || scope.probed || null;
      const [site, dls, comp, act, prem] = await Promise.all([
        readSiteFormats(tab || focusTab), readDownloads(), readCompleted(), readDownloading(), readPremium(),
      ]);
      /* NAV_STALE_MASK 源头遮罩 —— 必须在这里（.then1 return）过滤！实测：.then2 的
         if/else 每个分支都用 media 重建 list（sniff-else 走 dropEmptyShells(media)），
         在 .then2 里过滤 list 会被重赋值冲掉（navDbg 显示 listN=0 而 DOM 行还在）。 */
      let mediaOut = target ? media.filter((m) => m.tabId === target.id) : media;
      /* ★ 站点归属过滤：只显示与当前页面**同站**的条目（跨站残留不再泄漏到新站页面）。
         页面 URL 与下游 `tabUrl` 用同一来源，保证过滤口径与渲染口径一致。 */
      mediaOut = filterSiteMedia(mediaOut, (focusTab && focusTab.url) || (tab && tab.url) || '');
      const _tid = tab && tab.id != null ? tab.id : null;
      /* ★ NO_NAV_MASK_SRC（用户：切换到新视频要保留旧行 —— 这里就是"旧行立刻消失"的源头）：
         遮罩在 .then1 return 前把"导航前发现的旧媒体"过滤成 mediaOut=[] ——
         实测切视频瞬间 mediaN 3→0（readMedia 原始返回 3，被这里滤掉），
         旧行立刻消失 + 新媒体到达前 ~2.6s 空窗（观感=渲染慢）。按用户要求保留历史 → 停用。 */
      return {
        media: mediaOut,
        /* DEDUP_HISTORY：同一次下载会在两个数据源里各出现一次 ——
           chrome.downloads 那条用 blob URL 的 UUID 当文件名（认不出来），
           SW 的 state.downloaded 那条才是我们自己算的正确名字（HTML Video.mp4）。
           不去重的话历史里同一次下载显示两遍，其中一条还是 UUID。
           规则：SW 记录优先；chrome.downloads 里只有「体积与 SW 记录对得上」
           的才视为同一次（按 体积 + 完成态 配对，避免误删真不同的下载）。 */
        dls: dedupeDownloads(comp || [], dls || []), act, prem, site,
        // ★ 必须把 URL 一起带出来：`tab` 这个变量只存在于上面那个回调里，
        //   下一个 .then() 的作用域**访问不到它**。
        //   之前踩过这个坑：直接在下游写 `(tab && tab.url)` 会抛
        //   `ReferenceError: tab is not defined`，打断整条 Promise 链 ——
        //   表现为「加一行就全线崩」，而且报错被 catch 吞掉、极难定位。
        tabUrl: (focusTab && focusTab.url) || '',
        // 页面标题：给嗅探条目做标题兜底（下方 fillMissingTitles）
        tabTitle: (tab && tab.title) || '',
        tabId: tab && tab.id != null ? tab.id : null,
      };
    })
      .then(({ media, dls, act, prem, site, tabTitle, tabId, tabUrl }) => {
      // 记住面板正在跟随哪个标签页 —— 下面 onRemoved 靠它判断「本页被关了」
      watchTab(tabId);
      /* ★ 记住当前标签页 id：PAGE_THUMB_FALLBACK 的 og:image 兜底要按 tab 取值
         （换页后旧 tab 的封面不能挂到新页的行上） */
      state.curTabId = tabId || null;
      // 数据优先级（与 ext-ytt 的 dlSiteLoad 一致：规则 → 嗅探 → 空态）：
      //   ① 站点规则取到档位 → 用它替换嗅探结果（避免同一视频两行）
      //   ② 否则用嗅探，但剔掉「无任何可用档位」的空壳
      //   ③ 全是空壳 → 行数为 0 + 标记 allShells，UI 显示说明性空态而非空列表
      let list = media, allShells = false;
      /* ── 与列表实现无关的附加状态（保留：额度 / 卡死检测 / 页面元信息） ── */
      state.quota = readQuotaSync();
      refreshQuotaBg();
      state.stuckNow = new Map();
      for (const a of act) { const sec = stuckOf(a); if (sec) state.stuckNow.set(a.hash, sec); }
      try {
        const _vm = /[?&]v=([\w-]{6,})/.exec(tabUrl || '');
        state.pageMetaFresh = !!(_vm && state.pageMeta && state.pageMeta.id === _vm[1]);
      } catch (e) { state.pageMetaFresh = false; }
      /* 导航遮罩随原版管线一并移除（历史保留就是靠"不遮罩、不 pick"） */
      state.navAt = 0; state.navAtTabId = null;
      state.followTabId = (tabId != null) ? tabId : null; state.followUrl = tabUrl || '';
      let _siteRow = null;
      // ★ [5t17] DRM 保护的视频：不渲染任何档位，改为显示明确原因
      state.drmNotice = !!(site && site.drm);
      if (site && site.drm) {
        /* RENDER_BRANCH_DBG：记录实际走了哪条渲染分支 */
        try { globalThis.__cfRenderDbg = { branch: "drm", siteItems: (site && site.items && site.items.length) || 0, siteFailed: !!(site && site.failed), sitePending: !!(site && site.pending), mediaLen: (media || []).length, at: Date.now() }; } catch (e) {}
        list = [];
      } else if (site && site.items && site.items.length) {
        /* RENDER_BRANCH_DBG：记录实际走了哪条渲染分支 */
        try { globalThis.__cfRenderDbg = { branch: "site-items", siteItems: (site && site.items && site.items.length) || 0, siteFailed: !!(site && site.failed), sitePending: !!(site && site.pending), mediaLen: (media || []).length, at: Date.now() }; } catch (e) {}
        try { globalThis.__cfTickDbg = { at: Date.now(), step: "A-branch-entry" }; } catch (e) {}
      /* ★ PRECEDENCE_FIX：`site && site.failed || site.pending` 因为 && 优先级高于 ||，
         实际是 `(site && site.failed) || site.pending` —— site 为 null 时求值 `site.pending`
         **直接抛 TypeError**，整个 render 中断，DOM 永远停在上一次渲染的结果上。
         实测症状：面板诊断显示「规则 ok:true n=24」，DOM 却始终是那一行预播碎片
         （listHash=media_hash_… firstType=http_playlist），用户点下载只拿到 0.19MB。
         必须加括号把 pending 也纳入 site 的空值保护。 */
        /* ★ [5t11] patchHeaders → 真正下发 Referer/Origin。
           规则里 `patchHeaders: 'page'` 的语义就是「用页面自身的头去请求」。
           站点规则类媒体没有扩展嗅探的 sent_headers，此前 headers 恒为 null →
           抖音这类**强制校验 Referer** 的 CDN 直接 403。
           Origin 用页面 origin，Referer 用完整页面 URL（多数 CDN 只查 origin）。 */
        let siteHeaders = null;
        if (site.patchHeaders && site.pageUrl) {
          try {
            const o = new URL(site.pageUrl);
            siteHeaders = [['Referer', o.href], ['Origin', o.origin]];
          } catch { siteHeaders = null; }
        }
        try { globalThis.__cfTickDbg = { at: Date.now(), step: "B-before-build-row" }; } catch (e) {}
        /* ★ SITE_ROW_HASH_PER_VIDEO（2026-10-11）：站点行 hash 原来恒为 `site:<站>`，
           而内页每切换一条视频都会产出新的一行 → _dedupeByHash 把它们**全部合并成一行** →
           用户看到"滚动了视频还是不更新"（实测抖音：滚动 6 次切换了 6 条，rows 恒为 2）。
           现在 hash 带上**当前视频 id**（从 pageUrl 提取，站点无关）：换一条 → 换一个 hash → 正常累积。
           提取顺序：常见视频参数 → 路径末段长数字 → URL 里最长的数字串。 */
        const _vidKey = (() => {
          try {
            const declaredId = String(site.id || '').trim();
            if (declaredId) return declaredId;
            const u = String(site.pageUrl || '');
            const m = u.match(/(?:modal_id|vid|aweme_id|v)=(\d{6,})/) || u.match(/\/(\d{6,})(?:[?#]|$)/) || u.match(/(\d{9,})/);
            if (m) return m[1];
            const seed = u || String((site.items && site.items[0] && site.items[0].url) || '');
            if (!seed) return '';
            let h = 2166136261;
            for (let k = 0; k < seed.length; k++) { h ^= seed.charCodeAt(k); h = Math.imul(h, 16777619); }
            return 'u' + (h >>> 0).toString(36);
          } catch (e) { return ''; }
        })();
        list = [{
          hash: 'site:' + site.site + (_vidKey ? ':' + _vidKey : ''),
          type: site.site,
          title: site.title,
          duration: site.duration,
          initiator: '',
          /* ★ THUMB_SITE_ROW（2026-10-11 方案 A 收尾）：站点规则行原来**写死空封面** ——
             而 bilibili 面板显示的就是这一行（走 site-items 分支）→ 缩略图永远空白。
             封面由规则 params.thumbPath 经引擎取回、随 siteFormats 的 `thumb` 一起到达。 */
          thumbnail: normThumb(site.thumb || ''),
          hasDrm: false,
          isYoutube: false,
          masterUrl: '',
          cache: 'default',
          headers: siteHeaders,
          playlist: site.items.map((it) => ({
            // ★ 解析要吃多种标签格式：B 站是「480P · 852x480 · 0.79Mbps」，
            //   旧代码只认小写 `1080p` → 解析不到 → UI 只能显示 "Default"。
            h: Number(it.h) || heightFromLabel(it.label),
            w: Number(it.w) || null,
            bw: Number(it.bw) || bitrateFromLabel(it.label),
            demuxer: 'mp4',
            video: it.url,
            audio: it.audio || '',
            contentLength: (it.size || 0),
            estimatedSize: Number(it.estimatedSize) || 0,
            audioBw: Number(it.audioBw) || 0,
            // ★ [5t10] 备用镜像必须带进条目，否则 pickLiveUrl 拿不到候选
            //   （B站 PCDN 轮换主机，撞上 403 那台就必失败）
            alts: Array.isArray(it.alts) ? it.alts : [],
            audioAlts: Array.isArray(it.audioAlts) ? it.audioAlts : [],
          })),
          _site: site,
        }];
        /* SITE_ROW_REASSERT：这就是站点规则那一行，钉住它 */
        _siteRow = list[list.length - 1];
        try { globalThis.__cfTickDbg = { at: Date.now(), step: "C-row-built", listLen: list.length }; } catch (e) {}
        /* ★ BRANCH_ORDER_FIX：这一块（规则匹配但没数据 → 不渲染可点行）原来被插到了
           site-items 分支的**开头**，把分支劈成了两半：site-items 成了空块，
           而站点行的构造被挪进了这里 —— 结果「规则有 24 档」时走的是空分支，
           list 保持嗅探结果，面板永远显示那一行预播碎片（用户点下载只拿到 0.19MB）。
           现在把它放回站点行构造之后，if/else 链才是对的。 */
      } else if (site && (site.failed || site.pending)) {
        /* RENDER_BRANCH_DBG：记录实际走了哪条渲染分支 */
        try { globalThis.__cfRenderDbg = { branch: "failed-or-pending", siteItems: (site && site.items && site.items.length) || 0, siteFailed: !!(site && site.failed), sitePending: !!(site && site.pending), mediaLen: (media || []).length, at: Date.now() }; } catch (e) {}
        /* ★ SITE_PENDING_NO_SNIFF：规则**匹配了**但还没拿到数据 → 不回落嗅探。
           用户反馈「下载得太早」：嗅探行在规则数据到达前就可点，
           实测点下去下到的是 lf-douyin-pc-web.douyinstatic.com 的静态 UI 动画（0.19MB），
           真视频是几十 MB。规则已 matched 时宁可先显示空态+提示（state.siteHint 会给原因），
           也不能把嗅探到的预播碎片当视频列给用户。
           未匹配规则（matched:false）的站点照常走嗅探，不受影响。 */
        /* ★ SITE_FAILED_FALLBACK_SNIFF（2026-10-09 实测修复）：
           原来这里一律 list = []（SITE_PENDING_NO_SNIFF，怕把 0.19MB 的静态 UI 动画当视频）。
           实测抖音视频页：规则 matched=true 但 n=0 —— 当前视频的数据不在 /aweme/v1|v2/web/* 的
           响应里，SSR 只有 awemeId 元数据、**没有 play_addr/bit_rate**（证据见
           injected/douyin-api-index.js 的 CF_DY_SSR 注释与 diag-dy-ctx.mjs 输出）；
           而嗅探器**确实抓到了真流**：douyinvod 直链 71.9MB / 59.0MB / 15.2MB / 14.8MB
           （另有 199KB 的 douyin-pc-web/uuu_265.mp4 与 ~200KB 特效素材，属站点装饰，已由
            扩展后的 isSiteAsset 过滤掉）。于是面板 0 行 = 用户报的「随便打开都是 bug」。
           改为：回退嗅探结果（仍走 dropEmptyShells 过滤），过滤后为空才回落空态 + hint。
           规则成功（items 非空）的路径完全不受影响。 */
        const _rs = dropEmptyShells(media);
        list = _rs.list;
        allShells = _rs.allShells;
      /* NO_ROW_WHEN_SITE_EMPTY：规则**匹配了但没取到档位**（failed / items 空）时，
         绝不建行 —— 上一轮我把「8 行预播碎片」变成了「1 行空壳」，
         用户截图看到的就是它：标题是页面标题、没有下拉也没有下载键。
         这里置空列表，由 site.hint 说明原因（面板已有显示 hint 的空态分支）。 */
      } else {
        /* SITE_FAIL_USE_SNIFF：规则失败（或没给档位）时**退回嗅探结果**，
           但走 dropEmptyShells 过滤掉空壳与预播碎片。
           上一轮我在这里直接 list = [] —— 太激进：抖音改版后 RENDER_DATA 里
           已经没有 videoDetail（规则必然失败），但嗅探器能发现真视频
           （实测 discovered … video/mp4 https://v26-web.douyinvod.com/…），
           清空等于把一个能下的视频藏起来。
           与最初的唯一差别是**加了过滤**：最初不过滤，直接把 8 条碎片全列出来。 */
        try { globalThis.__cfRenderDbg = { branch: "sniff-else", siteItems: (site && site.items && site.items.length) || 0, siteFailed: !!(site && site.failed), sitePending: !!(site && site.pending), mediaLen: (media || []).length, at: Date.now() }; } catch (e) {}
        const _r = dropEmptyShells(media);
        list = _r.list;
        allShells = _r.allShells;
      }
      /* ★ 平台策略统一入口：碎片行过滤 + 单条 feed 收敛（实现见 content/platforms/*.js） */
      {
        const _ttf = state.ttFeed || {};
        const _fpol = _polOf(tabUrl);
        try { globalThis.__cfTickDbg = { at: Date.now(), step: "before-apply", listLen: list.length, mediaLen: (media || []).length }; } catch (e) {}
        /* ★ FIBER_FEED（2026-10-12，为 Instagram Stories）：
           active 探针从 React fiber 里读到了**直链**（照竞品 Video Downloader Web 的 js/instaStory.js：
           从 <video> 的 __reactFiber 上溯读 implementations[].data.hdSrc），
           但 fiber 里的 URL 不在 SW 的嗅探池里（IG 是 MSE/blob 播放，嗅探拿不到）→
           通过**既有的 page_feed 通路**入库（SW 存储 → 下一 tick 面板成行）。
           节流：同一组 URL 只发一次（state.__fiberFeedKey），避免每 tick 重发。 */
        try {
          const _fu = (_ttf && Array.isArray(_ttf.fiberUrls)) ? _ttf.fiberUrls.filter((x) => x && x.url) : null;
          if (_fu && _fu.length && String(_ttf.id || '').trim()) {
            /* Same URLs can gain title/cover after the first probe; include metadata so the stored feed row refreshes. */
            const _key = [
              _fu.map((x) => x.url).join('|'),
              String(_ttf.id || ''),
              String(_ttf.desc || '').slice(0, 120),
              String(_ttf.titlePrefix || ''),
              String(_ttf.thumb || ''),
              String(Number(_ttf.dur) || 0),
            ].join('\u001f');
            if (state.__fiberFeedKey !== _key) {
              state.__fiberFeedKey = _key;
              const _items = _fu.map((x, i) => ({
                id: 'fiber_' + String(_ttf.id) + '_' + i,
                title: String(_ttf.desc || (_ttf.titlePrefix && _ttf.id ? _ttf.titlePrefix + ' ' + _ttf.id : '')).slice(0, 120),
                duration: Number(_ttf.dur) || 0,
                thumb: String(_ttf.thumb || ''),
                tiers: [{ url: x.url, alts: [], label: /hd/i.test(String(x.key || '')) ? 'HD' : 'SD', h: Number(_ttf.videoHeight) || null, w: Number(_ttf.videoWidth) || null, bw: 0, size: 0 }],
              }));
              try {
                chrome.runtime.sendMessage({ msg: { name: 'page_feed', data: { items: _items, site: (state.caps && state.caps.id) || '', pageUrl: tabUrl || '', tabId: tabId } }, channel: 1 });
                try { globalThis.__cfFiberFeedDbg = { n: _items.length, keys: _fu.map((x) => x.key), at: Date.now() }; } catch (e) {}
              } catch (e) {}
            }
          }
        } catch (e) {}
        const _pr = applyPlatformList(list, {
          url: tabUrl,
          pageDur: Number(state.pageMeta && state.pageMeta.duration) || 0,
          activeId: _ttf.id || '', feed: !!_ttf.feed, dur: Number(_ttf.dur) || 0,
          /* ★ ACTIVE_SRC（2026-10-11）：抖音规则行的直链里**不含 aweme_id**，无法按 id 命中当前行；
             改由 activeProbe 回报 <video>.currentSrc 的 host+pathname（与规则行同源同路径）来匹配。 */
          src: String(_ttf.src || ''),
          /* ★ ACTIVE_DESC（2026-10-11）：抖音当前视频的 desc（来自页面侧 __cfDYIndex[modal_id]，
             activeProbe 在 MAIN world 读得到）。singleFilter 用它匹配规则行的 title ——
             抖音是 MSE 播放（currentSrc 为 blob:）、直链又不含 aweme_id，只有 desc 能可靠命中。 */
          desc: String(_ttf.desc || ''),
          probed: !!(state.ttFeed && state.ttFeed.tabId === tabId),
          /* ★ AUTO_DETAIL 接入：平台没声明 needsActive 时，用自动内页判定兜底（新站零配置即获得内页语义） */
          needsActive: needsActiveOf(tabUrl, _fpol, state.caps),   /* ★ P1：钩子 → 数据 detail → 数据 panel */
          seen: (state.ttSeen && state.ttSeen.tabId === tabId) ? state.ttSeen.items : [],
          tabId: _ttf.tabId,
          /* ★ CTX_POOL（2026-10-10，Facebook 滚动抓新视频）：上面 if/else 链产出的 list
             在「规则命中」时已被缩成 1 条过期 site 行，分支前的**原始媒体池**（media）
             到不了 singleFilter —— 平台策略（platforms/facebook.js）按当前时长从池里
             选行必须拿到它。纯增量字段，其它平台策略不读、零影响。 */
          pool: media,
          thumb: _ttf.tabId === tabId && _ttf.thumb !== undefined ? String(_ttf.thumb || '') : ((site && site.thumb) || ''),
          thumbMap: _ttf.tabId === tabId && Array.isArray(_ttf.thumbMap) ? _ttf.thumbMap : [],
          /* ★ P2′：把该站能力表（规则 params）显式传给平台策略 —— 策略不必自己解析 URL/查规则 */
          caps: state.caps || null,
        });
        try { globalThis.__cfTickDbg = { at: Date.now(), step: "after-apply", outLen: (_pr && _pr.list && _pr.list.length) || 0, applied: !!(_pr && _pr.list) }; } catch (e) {}
        if (_pr && _pr.list) list = _pr.list;
        if (_pr && _pr.hit) state.ttHit = { tabId: _pr.tabId, items: _pr.list, at: Date.now() };
        /* ★ TT_SEEN：把『滚过的条目』按标签页存下来（新的在最前），下次 tick 回传给策略 */
        if (_pr && _pr.seen && _pr.seen.length) state.ttSeen = { tabId: tabId, items: _pr.seen, at: Date.now() };
        /* ★ TT_SEEN_RESET：跟随的 URL 变了（换页/进详情）就丢掉上一页的"滚过条目"，
           否则新页面首帧会先显示上个页面残留的行（用户报「首次打开视频对不上」）。
           ⚠️ 2026-10-11 修正：判据从**整条 URL** 改为 **host + pathname** ——
           抖音/TikTok 的内页切换视频只改 query 里的 modal_id（实测 /jingxuan?modal_id=A → ?modal_id=B），
           整条 URL 比较会把累积误清 → seen=[] → outLen=0 → 面板空
           （用户报「这种的也识别不了」：初始 rows=1，切换后 rows=0）。 */
        /* ★ SEEN_KEEP_ON_INNER（2026-10-13，用户：「所有内页，都要按照换视频就增长的规律」）：
           原判据 = host+pathname 变了就清。对「视频 id 在 pathname 里」的站是**错的**：
             YouTube  /watch?v=A→?v=B           pathname 不变 → 累积保留 ✓
             抖音     /jingxuan?modal_id=A→?modal_id=B  pathname 不变 ✓
             TikTok   /@uA/video/1 → /@uB/video/2      **pathname 变 → 每次切换都被清** ✗
             Bilibili /video/BV1 → /video/BV2          同上 ✗
           新判据（只在**真的离开内页语境**时清，其余一律保留 → 每换一个视频 +1 行）：
             ① origin 变了（换站）→ 清；② 当前不是内页（回首页/网格/搜索/个人页）→ 清。
           "是否内页"由各站 detail 规则 / 平台钩子 / 通用兜底决定（autoDetailInfo，不含站点名）。
           跨站或回列表页仍会清，不会把上一页的行留在新页面上（保留原意）。 */
        try {
          const _org = (s) => { try { return new URL(String(s || '')).origin; } catch (e) { return String(s || ''); } };
          let _isDetNow = false;
          try { _isDetNow = autoDetailInfo(tabUrl, _polOf(tabUrl), state.caps).isDetail; } catch (e) {}
          if (state.ttSeenUrl && (_org(state.ttSeenUrl) !== _org(tabUrl) || !_isDetNow)) state.ttSeen = null;
          state.ttSeenUrl = tabUrl;
          try { globalThis.__cfSeenKeep = { url: String(tabUrl || '').slice(0, 90), isDetail: _isDetNow, kept: !!(state.ttSeen && state.ttSeen.items && state.ttSeen.items.length), n: (state.ttSeen && state.ttSeen.items && state.ttSeen.items.length) || 0, at: Date.now() }; } catch (e) {}
        } catch (e) {}
      }
      // ★ 标题兜底（原版）：嗅探到的 media 常常没有 title
      //   实测抖音（网页版）全程 title:null → UI 只能显示 "Untitled video"。
      //   判据从「空」放宽到「不像人话」（B站会报 flv480 这种技术串）。
      if (tabTitle) {
        for (const m of list) {
          const t = String(m.title || '').trim();
          if (!t || /^[\s\W]*(flv|mp4|hls|ts|m3u8|video|media|stream|source|index)[\w\d_.-]*[\s\W]*$/i.test(t)
            || t.length <= 2) {
            m.title = tabTitle;
          }
        }
      }
      /* ★ MERGE_AFTER_TITLE（我方设计，原版是在 readMedia 里 return annotateVariants(out)）：
         同一视频的多条通路（HLS 直连 / 格式流）必须**合并成一行**，档位取并集 ——
         否则「相同的没过滤」（实测切两个视频出现 6 行）。
         位置必须在**标题兜底之后**：嗅探条目标题为空时分组分不开（原版放 readMedia 里
         就踩过这个坑，所以当年挪到这里）。 */
      try { list = annotateVariants(list, tabUrl, tabTitle); } catch (e) {}
      /* ★ THUMB_FILL（2026-10-11，方案 A 收尾）：合并成行后若该行**没有封面**，
         从本 tab 的原始媒体池里找"同一视频的另一条通路"把封面补上 ——
         实测 bilibili：嗅探条目（无封面）+ page_feed 条目（有封面，来自规则 thumbPath）
         合并成一行，而合并结果留下的恰好是无封面那条 → 面板 .thumb 里没有 img
         （verify-thumb 的 A3/A4 失败）。匹配判据刻意保守：**同 tab + 时长接近(±2s)**，
         且只在目标行确实没封面时才补；两条通路本就是同一视频，时长一致是硬约束。 */
      try {
        const _tpool = (media || []).filter((x) => x && x.thumbnail && x.siteHost);
        if (_tpool.length) {
          for (const _row of list) {
            if (_row.thumbnail) continue;
            const _rd = Number(_row.duration) || 0;
            const _rh = String(_row.siteHost || '');
            if (!_rd || !_rh) continue;         /* 归属未知/无时长 → 不补（宁缺勿串） */
            const _hit = _tpool.find((c) => {
              if (c === _row) return false;
              /* ★ 必须**同站**：实测只按时长匹配会把 bilibili 的封面贴到本地测试站的行上
                 （两个测试视频时长都是 232s）→ 串图。siteHost 是 P0′ 记录的归属，跨站一律不补。 */
              if (!_sameSite(String(c.siteHost || ''), _rh)) return false;
              const _cd = Number(c.duration) || 0;
              return _cd > 0 && Math.abs(_cd - _rd) <= 2;
            });
            if (_hit) _row.thumbnail = _hit.thumbnail;
          }
        }
      } catch (e) {}
      /* 列表页标记（原版语义）：TikTok 非详情页 = feed 页。
         ★ 唯一偏离原版：原版在这里 list = []（"列表页还没点内页就一大堆视频"），
           用户明确要求「滚动要增加到面板 / 跨页保留历史」→ 我们保留列表。 */
      /* 列表/feed 页判定交给平台策略（TikTok：非视频详情、非直播页 → feed 页） */
      let feedList = false;
      try {
        const _fpol = _polOf(tabUrl);
        if (_fpol && typeof _fpol.isFeedUrl === 'function') feedList = !!_fpol.isFeedUrl(tabUrl);
        /* ★ PROBE_FOR_NEEDSACTIVE（2026-10-11，抖音内页实测）：探针原来只在 isFeedUrl 为真时调用，
           而抖音只声明了 needsActive（内页需要「当前视频」）却没有 isFeedUrl → 永不探针 →
           state.ttFeed 恒空 → probed 恒 false → 空判让内页**永久 0 行**（实测 rows 1→0）。
           凡「需要当前条目」的页都应探针，故补上 needsActive 判据。 */
        if (!feedList && _fpol && typeof _fpol.needsActive === 'function') { try { feedList = !!_fpol.needsActive(tabUrl); } catch (e) {} }
        /* ★ AUTO_DETAIL 接入：连 needsActive 都没声明的站，用自动内页判定兜底（否则永不探针） */
        if (!feedList) { try { feedList = autoDetailInfo(tabUrl, _fpol, state.caps).isDetail; } catch (e) {} }
        /* ★ P1 数据驱动：规则声明了 active/detail/panel 也要探针（否则数据驱动的站永不探针） */
        if (!feedList) { try { const _cp = state.caps || {}; feedList = !!((_cp.active && _cp.active.sources && _cp.active.sources.length) || _cp.detail || (_cp.panel && _cp.panel.mode)); } catch (e) {} }
      } catch (e) { feedList = false; }
      /* ★ TT_SINGLE：竖向单条 feed 页每 ~1.2s 探一次「当前在播条目 id」（见 probeTtFeed 注释） */
      try {
        const _now = Date.now();
        if (feedList && tabId != null && (!state.ttFeed || _now - (state.ttFeed.at || 0) > 1200)) {
          /* 这里不在 async 作用域（tick 的 .then 回调）→ 用 promise 链，探测结果下一个 tick 生效 */
          probeTtFeed(tabId, tabUrl).then((tt) => { if (tt) { tt.tabId = tabId; state.ttFeed = tt; } }).catch(() => {});
        }
      } catch (e) {}
      /* ★ FEED_JUNK_REVERTED（2026-10-09）：这里曾经「丢弃列表页上无真标题的媒体」，
         实测有害并被撤销：媒体先无标题→被丢、标题到达→又被收回，导致自证数字来回跳
         （用户报「一会 44 一会 66」），而且**新滚出来的条目整条消失**（用户报「新滚动的也不在最顶端」）。
         现在改成不动数量、只调顺序：无真标题的沉到下面（见下方排序），已下载的仍在最底。 */
      /* ★ 唯一保留的列表功能：× 从列表移除（用户要求） */
      if (state.dismissed && state.dismissed.size) list = list.filter((m) => !state.dismissed.has(m.hash));

      // 签名里带上阶段①的 status/percent/fetched，否则进度变化不会触发重绘
      const sig = JSON.stringify([
        list.map((m) => [m.hash, m.title, Number(m.duration) || 0, m.thumbnail || '',
          (m.playlist || []).map((p) => [p.video || '', p.audio || '', p.h, p.w, p.bw,
            p.contentLength, p.audioSize, !!p.audioOnly, p.demuxer || '', p.label || ''])]),
        dls.map((d) => [d.id, d.state, Math.round(d.got)]),
        act.map((a) => [a.id, a.status, a.percent, Math.round(a.fetched)]),
        [...state.stuckNow.keys()].join(','),   // ★ 卡死集合变化要触发重绘
        state.quota ? [state.quota.remaining, state.quota.pro, state.quota.offline ? 1 : 0].join(':') : '',   // ★ 额度变化要重绘
        [prem.blocked, prem.snooze, prem.hasLimit],
        allShells,
        feedList,   // ★ 必须进签名：列表页→详情页切换时空态文案要跟着变
        String(tabTitle || ''),   // ★ 页面标题变化（通用名→视频名）要重绘
        [state.pageThumb || '', state.pageThumbFor || ''],   // 页面封面异步到达时也要进入 render
      ]);
      /* ★ SIG_DBG（2026-10-11）：排查「内页切换到其它视频后面板不更新」——
         tick 埋点显示停在 `after-apply`（没到 `after-assign`），怀疑就是这行的签名早退。
         记录「签名是否相同 + list 首行的 hash/标题/档位数/首档 URL」，一次定性。 */
      try { globalThis.__cfSigDbg = { at: Date.now(), same: (sig === state.__sig),
        listLen: list.length,
        listFirst: list[0] ? [list[0].hash, String(list[0].title || '').slice(0, 30), (list[0].playlist || []).length, String((((list[0].playlist || [])[0]) || {}).video || '').slice(0, 45)] : null,
        sigLen: sig.length, prevLen: String(state.__sig || '').length }; } catch (e) {}
      if (sig === state.__sig) return;
      const prevSig = state.__sig;
      state.__sig = sig;
      state.media = list;
      try { globalThis.__cfTickDbg = { at: Date.now(), step: "after-assign", listLen: list.length, mediaLen: (state.media || []).length }; } catch (e) {}
      state.allShells = allShells;
      /* SITE_HINT_SHOWN：站点规则给的失败原因（site.hint）必须存下来并显示 ——
         原来 readSiteFormats 里读了 hint，但全文件**没有任何地方显示它**，
         于是规则失效时用户只看到空白/通用空态，不知道是「需要登录」还是「站点改版」。 */
      state.siteHint = String((site && site.hint) || '');
      /* ★ HINT_STRINGIFY：站点引擎的 why/error 可能是个**对象** —— 直接 String() 会得到
         "[object Object]"，把真正的失败原因吞掉（实测抖音诊断里就是它，害我多排查一轮）。 */
      try {
        const _h = site && (site.hint || site.why || site.error);
        if (_h && typeof _h !== 'string') {
          state.siteHint = String(_h.message || _h.msg || _h.why || (() => { try { return JSON.stringify(_h); } catch (e) { return '[details unavailable]'; } })()).slice(0, 200);
        }
      } catch (e) {}
      /* ★ PLATFORM_EMPTY_HINT_PRECEDENCE（2026-10-11 修）：平台策略的引导文案必须放在
         site.hint **之后** —— 否则会被上面的通用文案覆盖掉。
         踩过（抖音推荐页 /jingxuan）：site.hint='页面里没取到数据（可能需要登录或改版了）'
         把 douyin.js 的 emptyHint='抖音只在视频详情页抓取：点进具体视频（/video/…）再下载。'
         盖掉了 → 用户看到"可能需要登录或改版"，完全不知道该怎么办。
         平台 emptyHint 在"不需要引导"的页面（如抖音详情页）返回空串 → 不会盖掉真实失败原因。 */
      try {
        if (!list.length) {
          /* ★ EMPTY_HINT_DATA（2026-10-12）：引导文案改由**规则数据**提供 →
             改文案只改 JSON + 远程发版，不用发版扩展。
             数据形如 { feed, detail, other }：按"是否内页 / 是否 feed 页"取对应那条；
             空串 = 不覆盖 site.hint（与旧钩子同语义）。
             旧钩子保留为兜底（老规则 / 平台策略文件仍可用）。 */
          let _txt = '';
          const _eh = state.caps && state.caps.emptyHint;
          if (_eh && typeof _eh === 'object') {
            let _isDet = false;
            try { _isDet = autoDetailInfo(tabUrl, _polOf(tabUrl), state.caps).isDetail; } catch (e) {}
            /* ★ 必须**链式回退**（2026-10-12 实测踩到）：抖音只定义了 other，
               而 /jingxuan 被判成 feed 页 → 取 _eh.feed 得 undefined → 文案变空 →
               用户看到通用文案"可能需要登录或改版了"（实测）。
               注意：**detail 分支不回退** —— 详情页给空串是"刻意不提示"，
               回退会把别的页面的引导误显示到详情页。 */
            _txt = String((_isDet ? (_eh.detail || '')
              : (feedList ? (_eh.feed || _eh.other || '') : (_eh.other || _eh.feed || ''))) || '');
          } else {
            const _pp = _polOf(tabUrl);
            if (_pp && typeof _pp.emptyHint === 'function') _txt = _pp.emptyHint(tabUrl) || '';
          }
          // Old cached rules may still contain translated interface hints.
          if (/[\u3400-\u9fff]/.test(_txt)) _txt = 'Play the video or open its own page to see download options.';
          if (_txt) state.siteHint = _txt;
        }
      } catch (e) {}
      state.feedList = feedList;
      state.__curUrl = tabUrl || state.__curUrl || '';
      state.downloads = dls;
      // 过滤掉「扩展还没清、但文件已落盘」的阶段①条目
      state.active = pruneActive(act, dls);
      state.premium = prem;
      if (state.sel >= list.length) state.sel = 0;
      // 结构未变（只是进度在走）→ 走增量更新，避免整树重建导致进度条闪屏
      void prevSig;
      render();
      // ★ 这里不能是裸 `.catch(() => {})` —— tick 链里任何异常都会被静默吞掉，
      //  表现为「state 全对但界面不更新」，极难定位（本次 feedList 问题为此绕了 4 层探针）。
      //  改为把异常写进 body.dataset.cfErr：产品代码不依赖它，但任何 CDP 读取都
      //  能一眼看到断在哪（读法：document.body.dataset.cfErr）。
    }).catch((e) => {
      try {
        document.body.dataset.cfErr = (((e && e.stack) || (e && e.message) || String(e)) + '').slice(0, 300);
      } catch {}
    });
  }

  /* ---------------- 停靠模式（弹窗 ↔ 右侧侧边栏）----------------
     ★ 这是「点图标还是弹小窗 / 面板不靠边」的**唯一根因**（实测查清）：
       原版 SW 启动时会执行 Ob(U().dockmode)，按存储里的偏好调用
         sidebar → chrome.action.setPopup({popup:''}) + sidePanel.setOptions({enabled:true})
                   + setPanelBehavior({openPanelOnActionClick:true})
         popup   → chrome.action.setPopup({popup:'/content/popup.html'})
                   + sidePanel.setOptions({enabled:false})
       也就是说 **SW 在运行时用 setPopup 覆盖了 manifest** —— 所以只在 manifest 里
       删掉 action.default_popup 一点用都没有（实测 action.getPopup() 仍是 popup.html、
       sidePanel.getOptions().enabled 仍是 false）。
       我们的偏好默认是 'popup'，于是点图标永远弹小窗、侧栏被禁用。
     修法：UI 启动时把偏好同步为 sidebar 并**直接应用**同一套调用（等价于原版
       panel.js 里 {name:'redock', data:{mode}} 的效果），偏好写回存储，
       这样 SW 下次启动也不会再把它改回弹窗。用户之后可用工具栏按钮切回弹窗。 */
  async function applyDockMode(mode) {
    const side = mode !== 'popup';
    /* ★ 图标通路只有一条（内页实测）：
       · 弹窗恒为空（装回弹窗会让点击永远走弹窗通路）；
       · 行为标志恒 true 作为第二通路（弹窗为空时才生效）；
       · enabled=false 时**点击那一刻打不开侧栏** —— 这就是「要点两下才打开」的真因：
         第一下只把 enabled 改回来，第二下才 open 成功。
       所以「收回」用**短脉冲**隐藏：先 enabled:false（立刻隐藏），700ms 后自动 enabled:true
       （保持隐藏 —— 只有 open() 才会显示），下一次点图标第一下即可停靠。 */
    try { await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }); } catch (e) {}
    try { await chrome.action.setPopup({ popup: '' }); } catch (e) {}
    if (side) {
      try { await chrome.sidePanel.setOptions({ enabled: true }); } catch (e) {}
    } else {
      try { await chrome.sidePanel.setOptions({ enabled: false }); } catch (e) {}
      setTimeout(() => { try { chrome.sidePanel.setOptions({ enabled: true }).catch(() => {}); } catch (e) {} }, 700);
    }
    return true;
  }

  /* 「关掉页面就退出」：面板跟着视频页走，那个标签页一关，侧栏也一起关掉。
   不这么做的话，浏览器会把侧栏留在边上，显示一个属于已经不存在的页面的空面板。
   记的是面板当前跟随的标签页（tick 每轮刷新），不是「活动标签页」——
   否则用户切到别的标签页再关视频页，会误关。 */
  let watchedTabId = null;
  let onRemovedBound = false;
  function watchTab(id) {
    watchedTabId = id == null ? null : id;
    if (onRemovedBound) return;              // 监听只装一次
    onRemovedBound = true;
    try {
      chrome.tabs.onRemoved.addListener(async (tabId) => {
        if (watchedTabId == null || tabId !== watchedTabId) return;   // 关的不是本页，不管
        watchedTabId = null;
        state.media = []; state.downloads = []; state.active = [];
        try { render(); } catch {}
        // 关掉侧栏（弹窗模式下没有 sidePanel，忽略即可）
        try {
          if (chrome.sidePanel && typeof chrome.sidePanel.close === 'function') {
            const w = chrome.windows && chrome.windows.getLastFocused
              ? await chrome.windows.getLastFocused() : null;
            await chrome.sidePanel.close({ windowId: w && w.id });
          }
        } catch {}
      });
    } catch {}
  }

  /* 渲染后的收尾：把被压缩到放不下完整文字的副信息片段**整段**去掉。
     为什么必须放在 render 之后：
       构造 DOM 时还没 layout，`meta.scrollWidth > meta.clientWidth` 对 flex 容器
       恒为 false（子项被 flex-shrink 压缩后，容器本身并不溢出）——
       在那里判断等于没写，副信息会被压成「V.. · Sa… · Str…」这种碎片。
     正确判据是逐段看它自己有没有被截断（scrollWidth > clientWidth）。
     补充信息（Same video / up to 8K / 31 qualities）从右往左整段撤，
     连带它前面的分隔符一起收掉，避免留下孤零零的「·」。 */
  /* 收拾副信息必须排到**下一帧**：两条渲染路径（render 全量 / updateDynamic 增量）
     都只改 DOM，测量宽度得等浏览器完成 layout；
     而放在 render() 同步尾部调用会漏掉增量路径 —— 实测就是这么没生效的，
     副信息被压成了「V.. · Sa… · Str…」。用 rAF + 去重，两条路径都覆盖。 */
  let pruneScheduled = false;
  function schedulePrune() {
    if (pruneScheduled) return;
    pruneScheduled = true;
    requestAnimationFrame(() => { pruneScheduled = false; pruneMeta(); });
  }

  function pruneMeta() {
    for (const meta of document.querySelectorAll('#cf-v3 .mmeta')) {
      let dropped = false;
      for (const o of [...meta.querySelectorAll('span.opt')].reverse()) {
        if (o.scrollWidth > o.clientWidth + 1) {
          o.classList.add('off');
          const prev = o.previousElementSibling;
          if (prev && prev.classList.contains('sep')) prev.remove();
          dropped = true;
        }
      }
      if (dropped) {
        meta.title = [...meta.children]
          .filter((c) => !c.classList.contains('sep') && !c.classList.contains('off'))
          .map((c) => c.textContent).join(' · ');
      }
    }
  }

  async function loadThumbs() {
    try {
      const s = await chrome.storage.local.get('cf_thumbs');
      if (s && s.cf_thumbs) { state.thumbs = s.cf_thumbs; render(); }
    } catch { /* 没有就算了，显示占位 */ }
  }

  async function loadYtPar() {
    try {
      const s = await chrome.storage.local.get('cf_yt_par');
      const v = s && s.cf_yt_par;
      /* 默认 2（用户要求）；v===6 是历史默认残留 → 按未设置迁移成 2 */
      if (typeof v === 'number' && v >= 1 && v <= 16 && v !== 6) { state.ytPar = Math.floor(v); render(); return; }
      // 首次运行/旧默认残留：把默认 2 落盘，否则 worker 读不到就退回自身缺省。
      await chrome.storage.local.set({ cf_yt_par: state.ytPar });
    } catch { /* 用默认值 2 */ }
  }

  async function syncDockMode() {
    try {
      const st = await chrome.storage.local.get('global_persistent_state');
      const wrap = st && st.global_persistent_state;
      if (!wrap) { await applyDockMode('sidebar'); return; }   /* 首启：不应用模式的话
                                                               openPanelOnActionClick 恒 false → 点图标什么都不发生 */
      const v = wrap.__serde_val || wrap;
      const raw = v.dockmode && typeof v.dockmode === 'object' && '__serde_val' in v.dockmode
        ? v.dockmode.__serde_val : v.dockmode;
      const cur = raw === 'sidebar' ? 'sidebar' : (raw === 'popup' ? 'popup' : null);

      // 已经是我们期望的模式 → 只需确保运行时状态一致（SW 可能还没跑过）
      if (cur === 'sidebar') { await applyDockMode('sidebar'); return; }

      const m = await chrome.storage.local.get('cf_dock_user_set');
      // 用户手动选过 popup 就不动他；否则默认切成侧栏（用户要求：常驻右侧、高度拉通）
      if (m && m.cf_dock_user_set) { await applyDockMode(cur || 'popup'); return; }

      v.dockmode = { __serde_tag: 'primitive', __serde_val: 'sidebar' };
      await chrome.storage.local.set({ global_persistent_state: wrap });
      await applyDockMode('sidebar');
    } catch { /* 任何异常都不影响面板本体 */ }
  }

  const boot = () => {

    /* SELF_HEAL_DOCK：如果本次是「SW 停靠失败兜底」把弹窗装回来的，

       立刻清空弹窗设置并恢复行为 true —— 下一次点击继续尝试停靠侧栏，

       不会永久退化成弹窗（内页实测：弹窗会一直赢过行为标志）。 */

    (async () => {

      try {

        const w = await chrome.windows.getCurrent();

        if (w && w.type === 'popup') {

          await chrome.action.setPopup({ popup: '' });

          await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

        }

      } catch (e) {}

    })();
    // ★ 设置 dockmode —— **这一步以前完全缺失**：
    //   CSS 里整套「侧栏高度拉通 + 视频列表吃剩余高度 + 工具栏贴底」的规则
    //   （html[dockmode="sidebar"] …）全都依赖这个属性，但没有任何地方设置它，
    //   所以侧边栏模式下 body 按内容收缩、下面大片空白、设置栏浮在中间。
    //   （参考 ext-ytt 的 shell/main/pane 三段 flex 手法；我们同样一套 CSS，
    //     只要属性真正存在就生效。）
    try {
      const inSide = /sidebar\.html$/i.test(location.pathname);
      document.documentElement.setAttribute('dockmode', inSide ? 'sidebar' : 'popup');
    } catch {}
    // ★ Pro 状态下不显示「已达下载上限」提示条
    refreshProFlag();
    // 把停靠模式同步成「右侧侧边栏」（详见上面 syncDockMode 的注释）
    syncDockMode();
    applyPrefs().then(() => {
      mount();
      tick().then(() => { if (new URLSearchParams(location.search).get('batch') === '1') { history.replaceState(null, '', location.pathname); startBatchFlow(); } });
      loadYtPar();
      loadThumbs();
      // 进行中的下载需要高频刷新（进度/速度）
      setInterval(tick, 900);
    /* NAV_FAST_PAINT：SW 落盘（session 存储）后立即重绘，不再干等 900ms 轮询 ——
       新媒体从入库到面板可见从「最多1.3s」压到 ~0.5s；120ms 尾随合并连发。 */
    let _kickT = 0;
    try {
      chrome.storage.onChanged.addListener((ch, area) => {
        if (area !== 'session' || !ch || !ch.global_session_state) return;
        if (_kickT) return;
        _kickT = setTimeout(() => { _kickT = 0; try { tick(); } catch (e) {} }, 120);
      });
    } catch (e) {}
    /* NAV_INSTANT：URL 变化**即时**标记 navAt（tabs.onUpdated，不等900ms tick），
       配合遮罩宽限 1500→700ms。实测（repro-yt-speed navDbg）：A跳转前0.7s 的重取媒体
       会落进 1500 宽限存活、占住分组行直到新媒体组内压过 —— 用户看到的"10几秒"。 */
    try {
      chrome.tabs.onUpdated.addListener((id, info) => {
        if (info.url && id === state.followTabId && info.url !== state.followUrl) {
          state.navAt = Date.now(); state.navAtTabId = id;
          state.followTabId = id; state.followUrl = info.url;
          if (!_kickT) _kickT = setTimeout(() => { _kickT = 0; try { tick(); } catch (e) {} }, 60);
        }
      });
    } catch (e) {}
      try {
        chrome.storage.onChanged.addListener((ch, area) => {
          if (area === 'session' && ch.global_session_state) tick();
          if (area === 'local' && ch.cf_palette) applyPrefs().then(render);
        });
      } catch {}
    });
  };
  window.CFDesktop?.subscribe(() => { render(); window.CFDesktop.updateDom(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
