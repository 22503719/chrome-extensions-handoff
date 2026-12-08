/* ============================================================================
   ClipForge — 站点取数驱动（扩展页面侧）
   ---------------------------------------------------------------------------
   为什么放在页面侧而不是 Service Worker：
     manifest 声明 type:"module"，往压缩后的 service/main-v2.js 顶部插
     import() / importScripts 都会让 SW 直接启动失败（service_worker target
     根本不存在、面板全白）。改为由 popup/sidebar 用 chrome.scripting 自行驱动，
     完全不碰 Service Worker 源文件。

   取数逻辑移植自本机已有实现：
     D:\新建文件夹 (3)\dsh-workspace\chrome-ext-2026\ext-ytt\popup.js
     的 tiktokPageFormats()（L884–1015）——逻辑原样保留：
       ① chrome.scripting.executeScript 在 MAIN world 读页面 SSR JSON
       ② 路径 / 档位 / 镜像序号全部来自远程规则，站点改版不必重新发版
       ③ 竖屏取短边、水印档排最后、h264 优先
   ========================================================================== */
(() => {
  if (window.__cfSitePage) return;
  window.__cfSitePage = true;

  const R = () => (window.CF_RULES || globalThis.CF_RULES || null);

  /* ★ THUMB_NORM（2026-10-11 实测）：bilibili 的封面字段是 `http://`（或协议相对 `//`），
     而面板是 https 扩展页 —— 加载 http 图片会被浏览器当 Mixed Content **直接拦掉**
     （面板 makeThumb 的 onerror 会移除 img，表现为"页面上根本没图"）。统一提升到 https；
     实测同一张图 https 可正常返回。 */
  const normThumb = (u) => {
    const s = String(u || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    return s.replace(/^http:\/\//i, 'https://');
  };

  /* ---------------- 工具 ---------------- */
  /* 字幕探活缓存（③ Reddit）：siteFormats 每 tick 都跑，正/负结果都记，5 分钟 TTL 防重复请求 */
  const _subsProbeCache = new Map();
  const idFromUrl = (u, re) => {
    try { const m = String(u || '').match(new RegExp(re || '/video/(\\d{6,})')); return m ? m[1] : null; }
    catch { return null; }
  };

  /* ---------------- 取数 ---------------- */
  async function extractByRule(tabId, rule, pageUrl) {
    if (!rule || typeof tabId !== 'number') return null;
    const rules = R();
    if (!rules) return null;
    /* ★ RULE_TOPLEVEL_FALLBACK（2026-10-13）：规则里的 feedFromIndex / feedMax / detailRelated
   是**顶层**字段，而这里原来只取 rule.params → 读不到：
     · feedMax:12 被忽略 → Number(undefined)||100 → 实际收 100 条（实测 idxKeys=18 全收）
     · detailRelated:false 无效 → 详情页照样收"相关视频" → 累积 50+ 行（用户实测）
   现在 params 取不到时回退读规则顶层，缺省行为不变。 */
/* 显式合并（不用 Proxy：exotic 行为风险高于收益）——params 为主，顶层三个键补进来。
   语义：params 里已有同名的以 params 为准；否则用顶层值；都没有则 undefined（= 原行为）。 */
const P = Object.assign({}, rule.params || {});
for (const _k of ["feedFromIndex", "feedMax", "detailRelated", "feedTiers", "feedDurationIn", "feedThumbPath", "feedDurationPath", "feedIdPath", "feedSkipCurrent"]) {
  if (P[_k] === undefined && rule[_k] !== undefined) P[_k] = rule[_k];
}

    /* --- inline-dash（Facebook / Instagram）：扫内联 script 里的 DASH 清单 ---
       为什么需要：Facebook 把 MPD 塞在一大坨 handlePayload JSON 里，没有稳定的
       元素 id，page-json 的「元素 + 路径」模型取不到。
       实测（登录态 /watch/）：内联 script 里有
         videoDeliveryResponseFragment.videoDeliveryResponseResult.dash_manifests[0].manifest_xml
       MPD 的 profiles 是 isoff-on-demand ⇒ 每个 Representation 的 BaseURL
       就是完整文件直链，不用拼分片。 */
    if (rule.strategy === 'inline-dash') {
      if (typeof rules.__extractInlineDash !== 'function') return null;
      const res = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [P],
        func: rules.__extractInlineDash,
      });
      const r = res && res[0] && res[0].result;
      return r || null;
    }
    /* --- page-global-config（Vimeo）：读页面播放器配置 / 端点 --- */
    if (rule.strategy === 'page-global-config') {
      if (typeof rules.__extractPageConfig !== 'function') return null;
      // configEndpoint 需要视频 id（来自当前页 URL）
      const rid = idFromUrl(pageUrl || '', P.idFromUrl);
      /* MULTIVAR_SUBST（④ Bluesky）：{id}=第1捕获组（原语义），{g2}/{g3}=第2/3捕获组。getPostThread 需要 handle+rkey：uri=at://{g1}/app.bsky.feed.post/{g2}。 */
      const _gid = (() => { try { return new RegExp(P.idFromUrl).exec(pageUrl || '') || []; } catch { return []; } })();
      const _sub = (u) => String(u).replace(/\{(id|g\d+)\}/g, (_m, k) => (k === 'id' ? (_gid[1] || rid || '') : (_gid[Number(k.slice(1))] || '')));
      let ep = P.configEndpoint || '';
      if (ep) ep = rid ? _sub(ep) : '';
      /* preFetch：先打副作用请求（如 Reddit 预热），{id}/{gN} 同样替换 */
      const pf = (P.preFetch || []).map((u) => (rid ? _sub(u) : '')).filter(Boolean);
      const res = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [
          P.globalNames || ['playerConfig'],
          P.progressivePath || 'request.files.progressive',
          P.hlsCdnPath || null,
          P.hlsDefaultCdnPath || null,
          P.titlePath || 'video.title',
          ep,
          typeof P.mirrorIndex === 'number' ? P.mirrorIndex : 0,
          pf,                        // preFetch 预热 URL（{id} 已替换）
          P.durationPath || '',
          P.durationFromVariant || false,   /* ④：master 无时长 → 变体 EXTINF 求和 */
          P.thumbPath || null,              /* ★ 封面路径（与 __extractInPage 同一参数，见其注释） */
        ],
        func: rules.__extractPageConfig,
      });
      // 取数函数是 async（端点 fetch），Chrome 会等它 resolve；这里再兜一层
      const v = res && res[0] && res[0].result;
      return v || null;
    }

    if (rule.strategy !== 'page-json') return null;
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [
        idFromUrl('', P.idFromUrl),
        P.elementId || '__UNIVERSAL_DATA_FOR_REHYDRATION__',
        P.globalNames || ['__$UNIVERSAL_DATA$__', '__UNIVERSAL_DATA_FOR_REHYDRATION__'],
        P.rootPath || '__DEFAULT_SCOPE__|webapp.video-detail|itemInfo|itemStruct',
        P.tiers || [],
        typeof P.mirrorIndex === 'number' ? P.mirrorIndex : 0,
        P.titleField || 'desc',
        P.videoField || 'video',
        P.idField === undefined ? 'id' : P.idField,
        P.dash || null,
        P.rewriteRules || null,
        P.rootPaths || null,          // 多个候选根路径（抖音精选页/视频页层级不同）
        P.apiIndex || null,           // SPA 接口累积索引（TikTok：见 injected/tiktok-api-index.js）
        P.mirrorSkip || null,         // 镜像主机跳过表（TikTok：v16-webapp-prime 恒 403）
        /* DURATIONIN_PARAM_FIX：durationIn 作为第 15 个参数传给 __extractInPage。
           不传的话引擎里那句会引用未定义的标识符 → 整个提取函数抛错 →
           所有 page-json 规则（bilibili / douyin）返回 0 条。 */
                P.durationIn || null,
                                P.listParts || null,   /* listParts：分P 展开（B站）*/
                                P.durationField || null,   /* durationField：时长字段名（B站 timelength）*/
                                P.thumbPath || null,       /* ★ THUMB_PATH（2026-10-11）：封面路径，支持 `|` 多候选；
                                                              bilibili 实测：root(__playinfo__.data) 里没有封面，
                                                              封面在 __INITIAL_STATE__.videoData.pic → 引擎做 window 基准兜底 */
      ],
      func: rules.__extractInPage,
    });
    /* TT_INDEX_FALLBACK：规则取不到时，直接读页面的接口累积索引。
       只对配了 apiIndex 的规则生效（目前是 TikTok），且只在规则无结果时兜底；
       主世界跑的这段是**自包含**的，不依赖规则引擎的任何 helper
       （这正是它绕开 __extractInPage 的意义）。 */
    const _first = (res && res[0] && res[0].result) || null;
    if ((!_first || !_first.items || !_first.items.length) && P.apiIndex && P.apiIndex.global) {
      try {
        const fb = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          args: [P.apiIndex.global, P.apiIndex.idRe || '/(\\d{6,})', P.videoField || 'video', P.titleField || 'desc', P.mirrorSkip || []],
          func: (gname, idRe, videoField, titleField, mirrorSkip) => {
            const out = { items: [], title: '', duration: 0, why: '' };
            try {
              const m = new RegExp(idRe).exec(String(location.href));
              const vid = m ? m[1] : '';
              if (!vid) { out.why = 'no-vid'; return out; }
              let root = null;
              try { const idx = window[gname]; if (idx && idx[vid]) root = idx[vid]; } catch (e) {}
              if (!root) {
                try {
                  const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
                  const j = JSON.parse(el.textContent);
                  root = (((j.__DEFAULT_SCOPE__ || {})['webapp.video-detail'] || {}).itemInfo || {}).itemStruct || null;
                } catch (e) {}
              }
              if (!root) { out.why = 'no-root'; return out; }
              out.title = String(root[titleField] || '').slice(0, 120);
              const v = root[videoField] || {};
              out.duration = Math.round(Number(v.duration) || 0);
              const skip = Array.isArray(mirrorSkip) ? mirrorSkip : [];
              const seen = {};
              const one = (e) => {
                if (!e) return '';
                if (typeof e === 'string') return e.trim();
                if (typeof e === 'object') { const s = e.src || e.url || e.Url || e.uri || e.Uri; return typeof s === 'string' ? s.trim() : ''; }
                return '';
              };
              const pick = (list) => {
                const arr = (Array.isArray(list) ? list : []).map(one).filter(Boolean);
                if (!arr.length) return '';
                const keep = arr.filter((u) => !skip.some((p) => u.indexOf(p) >= 0));
                return keep.length ? keep[0] : (skip.length ? '' : arr[0]);   /* TT_FALLBACK_V2：有 skip 时不给被封镜像 */
              };
              const add = (u, label, alts) => {
                if (!u || seen[u]) return;
                seen[u] = 1;
                const it = { url: u, audio: '', label: label || '', codec: '', note: '', size: 0 };
                const rest = (Array.isArray(alts) ? alts : []).map(one).filter((x) => x && x !== u && !seen[x]);
                if (rest.length) it.alts = rest;
                out.items.push(it);
              };
              /* ① bitrateInfo[]：每档自带 PlayAddr{Width,Height,UrlList} */
              /* TT_FALLBACK_V2：逐档取 URL，并补上**体积**（Bitrate×时长/8）。
                 原来只给 label、size=0 → 面板算不出体积，下拉只剩分辨率。
                 同时按 label 去重（TikTok 的 bitrateInfo 里同一分辨率有多条码率），
                 且**不退回被封镜像**（有 mirrorSkip 时下不动的条目不如不给）。 */
              const _durS = Math.max(1, Math.round(Number(v.duration) || 0));
              const _seenLabel = {};
              (Array.isArray(v.bitrateInfo) ? v.bitrateInfo : []).forEach((row) => {
                if (!row || !row.PlayAddr) return;
                const pa = row.PlayAddr;
                const list = pa.UrlList || pa.urlList || (pa.Uri ? [pa.Uri] : []);
                const arr = (Array.isArray(list) ? list : []).map(one).filter(Boolean);
                if (!arr.length) return;
                const keep = arr.filter((u) => !skip.some((p) => u.indexOf(p) >= 0));
                if (!keep.length) return;
                const u = keep[0];
                const h = Math.min(Number(pa.Width) || 9999, Number(pa.Height) || 9999);
                const label = (h > 0 && h < 9999) ? (h + 'p') : 'original';
                if (_seenLabel[label]) return;
                _seenLabel[label] = 1;
                const it = { url: u, audio: '', label: label, codec: String(row.CodecType || ''), note: '',
                  size: Math.round(((Number(row.Bitrate) || 0) / 8) * _durS) };
                const rest = keep.slice(1).filter((x) => x !== u);
                if (rest.length) it.alts = rest;
                if (!seen[u]) { seen[u] = 1; out.items.push(it); }
              });
              /* ★ FALLBACK_SNAKE（2026-10-13，修 C:Saved 最后一环）：抖音用 snake_case，
                 而下面只认 TikTok 的 bitrateInfo/playAddr/PlayAddrStruct → 抖音一条都读不到。
                 实测 dump：video.bit_rate[21]（含 play_addr{height,width,data_size}）/ play_addr / play_addr_h264。
                 ⚠️ 根治：把规则 tiers DSL 传进来，去掉这里的硬编码字段名（下一阶段）。 */
              try {
                const _durD = Math.max(1, Math.round(Number(v.duration) || 0));
                (Array.isArray(v.bit_rate) ? v.bit_rate : []).forEach((row) => {
                  if (!row) return;
                  const pa = row.play_addr || row.play_addr_h264 || null;
                  if (!pa) return;
                  const list = pa.url_list || (pa.uri ? [pa.uri] : []);
                  const arr = (Array.isArray(list) ? list : []).map(one).filter(Boolean);
                  if (!arr.length) return;
                  const keep = arr.filter((u) => !skip.some((p) => u.indexOf(p) >= 0));
                  if (!keep.length) return;
                  const u = keep[0];
                  const h = Math.min(Number(pa.height) || 9999, Number(pa.width) || 9999);
                  const label = (h > 0 && h < 9999) ? (h + 'p') : 'original';
                  if (_seenLabel[label]) return;
                  _seenLabel[label] = 1;
                  const it = { url: u, audio: '', label: label, codec: String(row.format || ''), note: 'nowm',
                    size: Number(pa.data_size) || Math.round(((Number(row.bit_rate) || 0) / 8) * _durD) };
                  const rest = keep.slice(1).filter((x) => x !== u);
                  if (rest.length) it.alts = rest;
                  if (!seen[u]) { seen[u] = 1; out.items.push(it); }
                });
                if (!out.items.length) {
                  const pa0 = v.play_addr || v.play_addr_h264 || null;
                  if (pa0) {
                    const arr0 = (Array.isArray(pa0.url_list) ? pa0.url_list : []).map(one).filter(Boolean);
                    const keep0 = arr0.filter((u) => !skip.some((p) => u.indexOf(p) >= 0));
                    if (keep0.length) {
                      const h0 = Math.min(Number(pa0.height) || 9999, Number(pa0.width) || 9999);
                      add(keep0[0], (h0 > 0 && h0 < 9999 ? h0 + 'p' : 'original'), keep0.slice(1));
                    }
                  }
                }
              } catch (e) {}
              /* ② 单条 playAddr ③ PlayAddrStruct ④ downloadAddr */
              try { add(pick(v.playAddr ? [v.playAddr] : []), 'original'); } catch (e) {}
              try {
                const pas = v.PlayAddrStruct;
                if (pas) {
                  const list = pas.UrlList || pas.urlList || [];
                  const arr = (Array.isArray(list) ? list : []).map(one).filter(Boolean);
                  if (arr.length) {
                    const keep = arr.filter((u) => !skip.some((p) => u.indexOf(p) >= 0));
                    const u = (keep.length ? keep : arr)[0];
                    const h = Math.min(Number(pas.Width) || 9999, Number(pas.Height) || 9999);
                    add(u, (h > 0 && h < 9999 ? h + 'p' : 'original'), arr.filter((x) => x !== u));
                  }
                }
              } catch (e) {}
              try { add(pick(v.downloadAddr ? [v.downloadAddr] : []), 'original'); } catch (e) {}
              out.why = out.items.length ? '' : 'no-items';
            } catch (e) { out.why = 'err:' + String(e).slice(0, 60); }
            return out;
          },
        });
        const fo = fb && fb[0] && fb[0].result;
        if (fo && fo.items && fo.items.length) return fo;
      } catch (e) {}
    }
    /* ★ TIKTOK_FEED（用户：「首页不显示视频，下拉也不读取」）：
       TikTok 首页/列表页 URL 里没有 video id，而规则只按 URL 的 id 取一条 → 永远 no-vid。
       但注入脚本（injected/tiktok-api-index.js，MAIN world）已把 item_list 响应累积进
       window.__cfTTIndex（实测 id→itemStruct 完整，含 bitrateInfo 各档）。
       这里在「URL 无 id + 规则声明 feedFromIndex」时，把索引条目整理成多条 feed 媒体，
       发给 SW 按普通媒体入库 → UI 复用现有行渲染（一行一个视频，可下拉选档位）。 */
    /* ★ FEED_GATE_BY_DATA（2026-10-11，用户：「改一个平台会影响其他平台么」）：
       原来门控里硬编码 `/tiktok\.com/i`（= "页面是 tiktok"）—— 这是**共享代码里的站点分支**：
       TikTok 首页 feed 因此**不能远程改**，而且和 platforms/tiktok.js 是两套判断。
       现在完全由**规则数据**决定：`apiIndex.global`（哪个页面全局对象存着接口累积索引）
       本身就是"本站走 apiIndex feed 通路"的声明（目前只有 tiktok 条目配了它）；
       `feedFromIndex` 保留为显式开关。→ 换站/换全局对象只改规则 JSON。 */
    const _feedGate = !!(P.feedFromIndex || (P.apiIndex && P.apiIndex.global));
    try { globalThis.__cfFeedDbg = { at: Date.now(), gname: (P.apiIndex && P.apiIndex.global) || null,
      gate: _feedGate, hasApiIndex: !!(P.apiIndex && P.apiIndex.global), url: String(pageUrl || '').slice(0, 46), n: -1, err: '' }; } catch (e) {}
    /* ★ LIST_PAGE_NO_CAPTURE（2026-10-11）：规则点名了列表页（panel.listPath）且当前 URL 命中
       → **连 feed 通路也不收集** —— 否则这些条目会经 page_feed 直接入 SW，
       由嗅探分支渲染成几十行，dataPanelFilter 的 listPath 拦不住（实测 /explore 铺 54 行）。 */
    const _listPath = (P.panel && P.panel.listPath) || '';
    let _isListPage = false;
    if (_listPath) { try { _isListPage = new RegExp(_listPath).test(String(pageUrl || '')); } catch (e) {} }
    /* ⚠️ 同样必须排除详情页：URL 里有视频 id（idFromUrl 命中）= 详情页 → 不算列表页 */
    const _hasVidNow = (() => { try { return new RegExp(P.idFromUrl || '/(\\d{6,})').test(String(pageUrl || '')); } catch (e) { return false; } })();
    /* ★ DETAIL_RELATED_GATE（2026-10-13）：详情页**不再收集相关视频**（规则开关）。
       竞品对照（Easy TikTok injex.js）：详情页只认 `webapp.video-detail.itemInfo.itemStruct`
       且校验 `id === URL 里的 id` → 只取当前那一条。
       我们的问题：详情页故意收"相关视频"（DETAIL_RELATED）叠加 panel.keepSeen:true
       → 每滚一次加 ≤12 条 → 累积 50+ 行（用户实测）。
       本项目 §5 验收标准第 1 条本就要求：竖向 feed 页**收敛为当前这一条**，不得几十行洪泛。
       缺省 = 原行为（其它站不受影响）；tiktok 规则置 detailRelated:false。 */
    const _detailNoRelated = (P.detailRelated === false) && _hasVidNow;
    /* ★ DETAIL_DELTA（2026-10-13，用户：一进去 40 条 ✗ 但滚动又不涨 ✗）：
       detailRelated 第三种取值 —— 'delta' = 详情页"相关视频"**滚动才逐条追加**：
       首次只记 id 不发（一进去只显示规则行=当前视频），之后只发新增 id。 */
    const _detailDelta = (String(P.detailRelated) === 'delta') && _hasVidNow;
    const _deltaSeen = (() => { try { return (globalThis.__cfDeltaSeen = globalThis.__cfDeltaSeen || new Map()); } catch (e) { return new Map(); } })();
    if (_feedGate && P.apiIndex && P.apiIndex.global && !(_isListPage && !_hasVidNow) && !_detailNoRelated) {
      try {
        const _hasVid = (() => { try { return new RegExp(P.idFromUrl || '/(\\d{6,})').test(pageUrl || ''); } catch (e) { return false; } })();
        /* ★ DETAIL_RELATED（用户：「详情页滚动根本抓取不到视频」）：详情页往下滚出的是
           "相关视频"（/api/related/item_list/，注入脚本已累积）。原来这里只在「无 video id」
           时才收集 → 详情页永远只有当前那一条。现在详情页也收集，但排除当前视频 id。 */
        {
          const fbr = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN',
            args: [P.apiIndex.global, P.videoField || 'video', P.titleField || 'desc', P.mirrorSkip || [], Number(P.feedMax) || 100,
              /* ★ FEED_TITLE_PREFIX_BY_DATA（2026-10-11）：标题前缀原来硬编码 'TikTok '，
                 改由规则 apiIndex.titlePrefix 给（跨 world 执行，必须走 args 传进去）。 */
              String((P.apiIndex && P.apiIndex.titlePrefix) || ''),
              /* ★ 末位 = 当前详情页的视频 id（详情页收集时跳过它，避免与规则行重复） */
              (() => { try { const m2 = new RegExp(P.idFromUrl || '/(\\d{6,})').exec(pageUrl || ''); return m2 ? m2[1] : ''; } catch (e) { return ''; } })(),
              /* ★ FEED_DSL_V2（2026-10-11）：feed 通路的档位/时长/封面用**专属键** ——
                 上一轮误用 P.tiers，而 TikTok 也有 tiers → 跳过它的 bitrateInfo 分支 → 打断 TikTok。
                 专属键只有抖音会设 → TikTok 三者皆无 → 其通路逐字节不变。 */
              Array.isArray(P.feedTiers) ? P.feedTiers : null,
              String(P.feedDurationIn || ''),
              String(P.feedThumbPath || ''),
              /* ★ 为 X/Twitter 补的两个通用键：时长字段路径 + 条目 id 字段名
                 （X 的时长在 media[].video_info.duration_millis、id 在 id_str） */
              String(P.feedDurationPath || ''),
              String(P.feedIdPath || ''),
              /* ★ feedSkipCurrent（2026-10-12，为 X）：是否跳过"当前页那个视频"。
                 缺省 true（= 原行为：当前条由站点规则行提供）；X 没有站点规则行 → 设 false。 */
              (P.feedSkipCurrent === false ? false : true)],
            func: (gname, videoField, titleField, mirrorSkip, max, titlePrefix, skipId, feedTiers, feedDurIn, feedThumbPath, feedDurPath, feedIdPath, feedSkipCurrent) => {
              const out = [];
              try {
                const idx = window[gname] || {};
                const ids = Object.keys(idx).slice(-max).reverse();     /* 新抓到的在前 */
                /* ★ 页面侧诊断（2026-10-12）：func 只能返回数组 → 细节写 window 供探针读取 */
                try {
                  window.__cfFeedDbgMain = { gname: gname, idxKeys: Object.keys(idx).length, ids: ids.length,
                    hasTiers: Array.isArray(feedTiers) ? feedTiers.length : String(feedTiers),
                    skipId: String(skipId || ''), skipCur: feedSkipCurrent !== false, loops: 0, pushed: 0, lastTiers: -1 };
                } catch (e) {}
                const skip = Array.isArray(mirrorSkip) ? mirrorSkip : [];
                const one = (e) => {
                  if (!e) return '';
                  if (typeof e === 'string') return e.trim();
                  if (typeof e === 'object') { const s = e.src || e.url || e.Url || e.uri || e.Uri; return typeof s === 'string' ? s.trim() : ''; }
                  return '';
                };
                for (const id of ids) {
                  try { window.__cfFeedDbgMain.loops++; } catch (e) {}
                  const it = idx[id];
                  if (!it) continue;
                  /* ★ 缺省仍跳过（原行为）；feedSkipCurrent:false 时不跳（X：没有站点规则行兜底） */
                  if (feedSkipCurrent !== false && skipId && String(id) === String(skipId)) continue;
                  const v = it[videoField] || {};
                  /* ★ feedDurationIn:'ms' → 毫秒换算成秒（只有抖音声明；TikTok 未声明 → 不变）
                     ★ feedDurationPath：时长不在 v.duration 时用数据给的路径取（X 在 media[].video_info）。 */
                  const _durSrc = feedDurPath ? (function () {
                    /* 内联路径解析（_pick 定义在下面的 _dslOn 块里，作用域取不到） */
                    for (const alt of String(feedDurPath).split('|')) {
                      let cur = it;
                      for (const k of alt.split('.')) { if (cur == null) break; cur = Array.isArray(cur) ? cur[Number(k)] : cur[k]; }
                      if (cur != null && cur !== '') return cur;
                    }
                    return 0;
                  })() : v.duration;
                  const _rd = Number(_durSrc) || 0;
                  const durS = Math.max(1, Math.round(feedDurIn === 'ms' ? _rd / 1000 : _rd));
                  const tiers = [];
                  const seenLabel = {};
                  /* ★ _pick 必须定义在**循环体层级**（2026-10-12 修）：
                     原来定义在下面的 `if (_dslOn) {}` 里 → 块作用域 → out.push 的 thumb 字段
                     在块外引用它 → ReferenceError → out.push 抛异常 → out 恒为空、面板 0 行 ✗
                     （实测：pushed 计数=1 但 executeScript 的 result=[]）。 */
                  const _pick = (root, path) => {
                    for (const alt of String(path || '').split('|')) {
                      let cur = root;
                      for (const k of alt.split('.')) {
                        if (cur == null) break;
                        cur = Array.isArray(cur) ? cur[Number(k)] : cur[k];
                      }
                      if (cur != null && cur !== '') return cur;
                    }
                    return null;
                  };

                  /* ★ FEED_DSL_V2：只有规则设了 feedTiers 才启用（抖音）；TikTok 没设 → 走原逻辑 */
                  const _dslOn = Array.isArray(feedTiers) && feedTiers.length > 0;
                  if (_dslOn) {
                    /* ★ _pick 已提到块外（2026-10-12）—— 原来定义在这里是**块作用域**，
                       而下面 out.push 的 thumb 字段在块外引用它 → ReferenceError
                       → out.push 抛异常 → out 恒为空 → 面板 0 行 ✗
                       （实测：pushed 计数=1，但 executeScript 的 result=[]）。 */
                    const _minWH = (node, useRoot) => {
                      const src = useRoot ? it : node;
                      const w = Number(_pick(src, 'video.width') || _pick(src, 'width') || _pick(src, 'play_addr.width') || 0);
                      const h = Number(_pick(src, 'video.height') || _pick(src, 'height') || _pick(src, 'play_addr.height') || 0);
                      const m = Math.min(w || 1e9, h || 1e9);
                      return (Number.isFinite(m) && m < 1e9) ? m : 0;
                    };
                    for (const spec of feedTiers) {
                      const node0 = _pick(it, spec.from);
                      const nodes = spec.per ? (Array.isArray(node0) ? node0 : (node0 ? [node0] : [])) : [node0];
                      for (const node of nodes) {
                        if (!node) continue;
                        const raw = _pick(node, spec.urlPath);
                        /* ★ urlField（2026-10-12，为 X/Twitter）：urlPath 可能是**对象数组**
                           （X 的 video_info.variants = [{bitrate,content_type,url},…]）→
                           用 urlField 取每个对象的 URL；字符串数组（抖音 url_list）行为不变。 */
                        const arr = (Array.isArray(raw) ? raw : [raw])
                          .map((x) => (spec.urlField && x && typeof x === 'object') ? one(x[spec.urlField]) : one(x))
                          .filter(Boolean)
                          .filter((u) => !skip.some((p) => u.indexOf(p) >= 0));
                        if (!arr.length) continue;
                        const size = Number(_pick(node, spec.sizePath)) || 0;
                        const urlWH = spec.labelMode === 'urlMinWH'
                          ? /\/(\d{2,5})x(\d{2,5})\//i.exec(arr[0]) : null;
                        const hh = urlWH ? Math.min(Number(urlWH[1]), Number(urlWH[2]))
                          : (spec.labelMode === 'minWH' ? _minWH(node, false)
                          : (spec.labelMode === 'rootMinWH' ? _minWH(node, true) : 0));
                        /* ★ labelPath（2026-10-12，为 X）：用某个数值字段当档位标签。
                           数值 > 1000 视为码率（bit/s）→ 显示成 Mbps（X 的 2176000 → 2.2Mbps）。 */
                        let _lp = spec.labelPath ? _pick(node, spec.labelPath) : null;
                        if (Array.isArray(_lp)) _lp = _lp.find((x) => x != null);
                        const _lpTxt = (typeof _lp === 'number' && _lp > 1000)
                          ? ((_lp / 1000000).toFixed(1) + 'Mbps')
                          : (typeof _lp === 'string' && _lp ? _lp : (typeof _lp === 'number' ? String(_lp) : ''));
                        const label = _lpTxt || (hh ? (hh + 'p') : String(spec.note || 'original'));
                        if (seenLabel[label]) continue;
                        seenLabel[label] = 1;
                        tiers.push({ url: arr[0], alts: arr.slice(1), label: label, h: hh || null, bw: 0, size: size });
                      }
                    }
                  }
                  (_dslOn ? [] : (Array.isArray(v.bitrateInfo) ? v.bitrateInfo : [])).forEach((row) => {
                    if (!row || !row.PlayAddr) return;
                    const pa = row.PlayAddr;
                    const raw = pa.UrlList || pa.urlList || (pa.Uri ? [pa.Uri] : []);
                    const arr = (Array.isArray(raw) ? raw : []).map(one).filter(Boolean);
                    const keep = arr.filter((u) => !skip.some((p) => u.indexOf(p) >= 0));
                    if (!keep.length) return;
                    const h = Math.min(Number(pa.Width) || 9999, Number(pa.Height) || 9999);
                    const label = (h > 0 && h < 9999) ? (h + 'p') : 'original';
                    if (seenLabel[label]) return;
                    seenLabel[label] = 1;
                    const bw = Number(row.Bitrate) || 0;
                    tiers.push({ url: keep[0], alts: keep.slice(1), label: label,
                      h: (h > 0 && h < 9999) ? h : null, bw: bw,
                      size: bw > 0 ? Math.round((bw / 8) * durS) : 0 });
                  });
                  if (!tiers.length) {
                    const u = one(v.playAddr) || one(v.downloadAddr);
                    if (u) tiers.push({ url: u, alts: [], label: 'original', h: null, bw: 0, size: 0 });
                  }
                  try { window.__cfFeedDbgMain.lastTiers = tiers.length; } catch (e) {}
                  if (!tiers.length) continue;
                  const _au = String((it.author && (it.author.uniqueId || it.author.nickname)) || '').trim();
                  const _ti = String(it[titleField] || '').trim();
                  /* ★ 标题必须可区分：UI 的 annotateVariants 会按归一化标题**合并成一行**，
                     空标题/同标题的 feed 条目会被并成一行（实测 listN=1 / mediaN=30）。 */
                  try { window.__cfFeedDbgMain.pushed++; } catch (e) {}
                  out.push({ id: String((feedIdPath ? it[feedIdPath] : it.id) || it.id || ''),
                    /* ★ 前缀来自规则数据（原来硬编码 'TikTok '） */
                    title: (_ti || ((_au ? '@' + _au + ' · ' : '') + (titlePrefix ? titlePrefix + ' ' : '') + String(it.id || '').slice(-6))).slice(0, 120),
                    /* ★ 封面：规则设了 feedThumbPath 就用它（抖音是蛇形 video.cover.url_list），否则原样 */
                    duration: durS,
                    thumb: (feedThumbPath ? (one(_pick(it, feedThumbPath)) || '') : (one(v.cover) || one(v.originCover) || '')),
                    tiers: tiers });
                }
              } catch (e) {}
              return out;
            },
          });
          try { globalThis.__cfFeedDbg.hasVid = _hasVid; } catch (e) {}
          /* ★ 诊断（2026-10-12）：把 feedTiers 的实参暴露出来 —— 判断 _dslOn 为何 false */
          try {
            globalThis.__cfFeedDbg.tierArg = Array.isArray(P.feedTiers) ? P.feedTiers.length : String(P.feedTiers);
            globalThis.__cfFeedDbg.durPath = String(P.feedDurationPath || '');
            globalThis.__cfFeedDbg.idPath = String(P.feedIdPath || '');
            globalThis.__cfFeedDbg.skipCur = P.feedSkipCurrent === false ? false : true;
          } catch (e) {}
          /* ★ FBR_SHAPE（2026-10-12 诊断）：func 明明 push 了 1 条（页面侧 __cfFeedDbgMain），
             面板却拿到 0 → 看 executeScript 的原始返回形状到底长什么样。 */
          try {
            globalThis.__cfFeedDbg.fbrType = Array.isArray(fbr) ? ('array[' + fbr.length + ']') : String(typeof fbr);
            const r0 = (Array.isArray(fbr) && fbr[0]) || null;
            globalThis.__cfFeedDbg.fbrKeys = r0 ? Object.keys(r0).join(',') : 'null';
            globalThis.__cfFeedDbg.resType = r0 ? (Array.isArray(r0.result) ? ('array[' + r0.result.length + ']') : typeof r0.result) : 'n/a';
            globalThis.__cfFeedDbg.resStr = r0 ? String(JSON.stringify(r0.result) || '').slice(0, 160) : 'n/a';
          } catch (e) { try { globalThis.__cfFeedDbg.fbrErr = String(e.message).slice(0, 70); } catch (e2) {} }
          const fitems = (fbr && fbr[0] && fbr[0].result) || [];
          try { globalThis.__cfFeedDbg.n = fitems.length; globalThis.__cfFeedDbg.sample = fitems[0] ? { id: fitems[0].id, tiers: (fitems[0].tiers || []).length } : null; } catch (e) {}
          /* ★ DETAIL_DELTA：详情页只发**新增** id；首次只记不发 */
          let _toSend = fitems;
          if (_detailDelta) {
            try {
              /* ★ DELTA_PER_PAGE（2026-10-13 实测修）：原来按 tabId 判"首次" ✗ ——
                 同一 tab 先逛主页（first=true 只记不发）再进详情页时 first=false
                 → 把索引里全部新 id 发出去 → 实测洪泛 82 行。
                 正确语义：**换页 = 重新开始**（一进新页面只显示当前这条，滚动再逐条加）。 */
              const _rec = _deltaSeen.get(tabId);
              const _page = String(pageUrl || '');
              const _samePage = !!(_rec && _rec.url === _page);
              const _prev = _samePage ? _rec.seen : new Set();
              const _first = !_samePage;
              const _fresh = fitems.filter((it) => it && it.id && !_prev.has(String(it.id)));
              for (const it of fitems) { if (it && it.id) _prev.add(String(it.id)); }
              _deltaSeen.set(tabId, { url: _page, seen: _prev });
              _toSend = _first ? [] : _fresh;
              try { globalThis.__cfDeltaDbg = { at: Date.now(), first: _first, total: fitems.length, fresh: _fresh.length, sent: _toSend.length }; } catch (e) {}
            } catch (e) { _toSend = fitems; }
          }
          /* ★ FEED_EARLY_RETURN_GUARD（2026-10-13，修详情页 0 行）：原来只要有 fitems 就提前返回 items:[]，
             于是 delta 首次跳过（_toSend 为空）时也提前返回 → 规则行永远到不了面板 → 详情页 0 行。
             改为：只有"真的发出了 feed 条目"时才走 feed 页语义。 */
          if (_toSend.length) {
            try {
              if (_toSend.length)
                chrome.runtime.sendMessage({ msg: { name: 'page_feed', data: { items: _toSend, site: (typeof rule !== 'undefined' && rule && rule.id) || '',   /* ★ 不再硬编码 'tiktok' 兜底：rule.id 由数据给 */ pageUrl: pageUrl || '', tabId: tabId }   /* ★ 必须带 tabId：本引擎跑在面板页里，sender.tab 不是目标页 */ }, channel: 1 });
            } catch (e) {}
            /* ★ 关键一步（实测）：规则在 feed 页本来就是「取不到单条」→ ok:false，
               若原样返回，UI 会走 failed-or-pending 分支，把**已经入库的 feed 媒体**盖掉
               （诊断实况：mediaLen=3 却 rows=0、branch=failed-or-pending）。
               这里返回「成功但无档位」，UI 就落到 sniff 分支去渲染媒体行。 */
            return { ok: true, matched: true, items: [], why: '', title: '', duration: 0, feed: true };
          }
        }
      } catch (e) { try { globalThis.__cfFeedDbg.err = String(e && e.message || e).slice(0, 90); } catch (e2) {} }
    }
    return _first;
    return (res && res[0] && res[0].result) || null;
  }

  /* ---------------- 档位排序（移植 popup.js L1024-1033） ---------------- */
  function sortItems(items, sortRules) {
    const list = sortRules || ['wm-last', 'h264-first', 'height-desc'];
    const bwOf = (x) => { const m = String(x.label || '').match(/([\d.]+)Mbps/); return m ? parseFloat(m[1]) : 0; };
    const hOf = (x) => {
      const s = String(x.label || '');
      const m = s.match(/(\d{2,5})p\b/) || s.match(/(\d{3,5})x\d{3,5}/);
      return m ? parseInt(m[1], 10) : 0;
    };
    return items.slice().sort((a, b) => {
      for (const r of list) {
        if (r === 'wm-last') {
          const aw = a.note === 'wm' ? 1 : 0, bw = b.note === 'wm' ? 1 : 0;
          if (aw !== bw) return aw - bw;                 // 水印排最后
        } else if (r === 'h264-first') {
          const ah = /h264|avc/i.test(a.codec) ? 0 : 1, bh = /h264|avc/i.test(b.codec) ? 0 : 1;
          if (ah !== bh) return ah - bh;                 // h264 优先
        } else if (r === 'height-desc') {
          const d = hOf(b) - hOf(a);
          if (d) return d;                              // 分辨率高在前
        }
      }
      return bwOf(b) - bwOf(a);
    });
  }
  const labelPart = (l) => String(l || '').split(' · ')[0].replace(/^DASH\s+/, '');
  const estSize = (label, dur) => {
    const t = String(label || '');
    const m = t.match(/([\d.]+)Mbps/i) || t.match(/([\d.]+)k(?![A-Za-z])/i);
    const d = Number(dur) || 0;
    if (!m || !d) return 0;
    const bps = /mbps/i.test(m[0]) ? parseFloat(m[1]) * 1e6 : parseFloat(m[1]) * 1e3;
    return Math.round(bps * d / 8);
  };

  /* ---------------- 对外：取当前标签页的站点档位 ---------------- */
  async function siteFormats(tabId, url) {
    try {
      const rules = R();
      if (!rules) return { ok: false, error: 'rules module missing' };
      let id = tabId, u = url;
      if (id == null) {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        id = tab && tab.id; u = u || (tab && tab.url);
      }
      if (id == null) return { ok: false, error: 'no tab' };
      if (!u) { try { u = (await chrome.tabs.get(id)).url; } catch {} }

      const { rule } = await rules.siteRuleFor(u || '');
      if (!rule) return { ok: true, matched: false, items: [] };    // 无专用规则 → 走通用嗅探
      if (rule.strategy === 'sniff') return { ok: true, matched: false, site: rule.id, items: [] };

      const P = rule.params || {};
      // Stop before MAIN-world extraction and page_feed persistence on blocked list routes.
      if (P.captureBlock) {
        try {
          if (new RegExp(P.captureBlock).test(String(u || '')))
            return { ok: true, matched: true, site: rule.id, blocked: 'list-page', items: [] };
        } catch (e) {}
      }
      const r = await extractByRule(id, rule, u);   // page-global-config 用 u 里的视频 id 拼 config 端点
      /* ★ TITLE_FROM_INDEX（用户：「详情页标题显示成站点名」）：
         规则主路径没给出 title 时，UI 会用**页面标题**兜底（于是显示 "TikTok - Make My Day"）。
         注入脚本的 __cfTTIndex[视频id] 里就有该视频的 desc → 这里补一次。
         只在「URL 带 video id + 规则 title 为空 + 有 apiIndex」时跑，不影响其它站点。 */
      try {
        if (r && !String(r.desc || r.title || '').trim() && P.apiIndex && P.apiIndex.global) {
          const _m = (() => { try { return new RegExp(P.idFromUrl || '/(\\d{6,})').exec(u || ''); } catch (e) { return null; } })();
          const _vid = _m ? _m[1] : '';
          if (_vid) {
            const tr = await chrome.scripting.executeScript({
              target: { tabId }, world: 'MAIN', args: [P.apiIndex.global, _vid, P.titleField || 'desc'],
              func: (gname, vid, titleField) => {
                try {
                  const idx = window[gname] || {};
                  const it = idx[vid];
                  return it ? String(it[titleField] || '').trim().slice(0, 120) : '';
                } catch (e) { return ''; }
              },
            });
            const _t = (tr && tr[0] && tr[0].result) || '';
            if (_t) r.desc = _t;
          }
        }
      } catch (e) {}
      /* ★ FEED_DISPATCHED（实测）：feed 媒体已由 extractByRule **直接发给 SW 入库**
         （TikTok 首页 URL 没有 video id，规则取不到单条 → 内层返回 feed:true）。
         外层原来会重建结果对象、把 feed 丢掉 → UI 按"规则失败"处理，
         用失败空态把已入库的 feed 行盖掉（诊断实况：mediaLen=3 / rows=0 / siteFailed=true）。
         这里透传，UI 就会落到 sniff 分支渲染 feed 媒体行。 */
      if (r && r.feed === true) {
        return { ok: true, matched: true, site: rule.id || '', items: [], feed: true, title: '', duration: 0 };
      }
      if (!r || !r.items || !r.items.length) {
        // ★ [5t17] DRM 保护的视频：把原因透传给 UI，显示明确空态而不是通用 No videos
        const why = (r && r.why) || '';
        if (why === 'drm') {
          return {
            ok: false, matched: true, drm: true, site: rule.id, items: [],
            error: 'DRM-protected (Apple FairPlay) — cannot be downloaded.',
          };
        }
        /* WHY_PASSTHROUGH：把提取器的内部中间态一起透出（诊断用）。
           站点规则「匹配了但取不到数据」时报的是一句笼统的话，
           没有这个就只能靠猜（实测排查 P.durationIn / 抖音 apiIndex 时都卡在这）。 */
        return { ok: false, matched: true, error: 'No video data was found. Try playing the video or signing in, then refresh the page.', items: [], why: (r && (r.why || r._why)) || null };
      }
      const sorted = sortItems(r.items, P.sort);
      const vid = r.id || idFromUrl(u, P.idFromUrl) || '';
      /* 字幕探活（③ Reddit）：规则 subsFrom 模板 → 首档 URL 派生 → 面板直探（<all_urls> 免 CORS）。
         探活+正文缓存（5min TTL）；200 且正文 ≥40 字节才算有字幕（403/S3 AccessDenied 剔除）。 */
      let subsOut = null;
      try {
        if (P.subsFrom && sorted.length && sorted[0].url && /^https?:\/\//.test(sorted[0].url)) {
          const _u = new URL(sorted[0].url);
          const _seg0 = (_u.pathname.split('/').filter(Boolean))[0] || '';
          const cands = (P.subsFrom || []).map((t) => String(t).split('{seg0}').join(_seg0).split('{origin}').join(_u.origin)).filter(Boolean);
          for (const cu of cands) {
            let c = _subsProbeCache.get(cu);
            if (!c || Date.now() - c.at > 300000) {
              try {
                const pr = await fetch(cu, { cache: 'no-store' });
                const txt = pr.ok ? await pr.text() : '';
                c = { at: Date.now(), text: (pr.ok && txt && txt.length >= 40) ? txt : '' };
              } catch { c = { at: Date.now(), text: '' }; }
              _subsProbeCache.set(cu, c);
            }
            if (c.text) { subsOut = [{ lang: 'en', url: cu, text: c.text.slice(0, 500000) }]; break; }
          }
        }
      } catch { subsOut = null; }
      /* ★ SITE_ROW_PERSIST（用户全站要求：「切换到新视频旧的就没了」）：
         规则站点的行是**按当前 URL 现算**的 —— 没有任何地方存过它，一换视频旧行就消失。
         这里把当前行按 page_feed 条目发给 SW（持久化到 storage.local cf_feed_*），
         换页后由面板的 DETAIL_FASTPATH 拼回来；同页显示时按标题/URL 去重，不会出现两行。 */
      try {
        if (sorted.length && tabId != null) {
          const _pid = vid || ('u' + String(sorted[0].url || '').slice(-48));
          chrome.runtime.sendMessage({ msg: { name: 'page_feed', data: {
            items: [{ id: _pid, title: r.desc || '', duration: Math.round(Number(r.duration) || 0),
              /* ★ THUMB_FLOW（2026-10-11）：这里原来**写死空串** —— 规则站的封面永远传不到 SW
                 （SW page_feed 入库是 `m.thumbnail_url = it.thumb || null`）→ 实测 bilibili 行
                 缩略图全空（池里 3 条 thumbnail_url 全空）。改用引擎按规则 params.thumbPath 取回的 r.thumb。 */
              thumb: normThumb(r.thumb),
              tiers: sorted.slice(0, 12).map((x) => ({ url: x.url, audio: x.audio || '', label: x.label || '',
                size: Number(x.size) || 0, bw: Number(x.bw) || 0, audioBw: Number(x.audioBw) || 0,
                h: Number(x.h) || 0, w: Number(x.w) || 0, alts: Array.isArray(x.alts) ? x.alts : [] })) }],
            site: rule.id || '', pageUrl: u, tabId } }, channel: 1 });
        }
      } catch (e) {}
      return {
        subs: subsOut,   /* ③ 字幕（有正文才非 null）*/
        ok: true, matched: true, site: rule.id,
        title: r.desc || '', duration: r.duration || 0, id: vid,
        /* ★ THUMB_EXPOSE（2026-10-11）：把引擎取到的封面透出给面板/持久化链路。
           实测漏了这一步时 __cfSite.siteFormats 的返回键里根本没有 thumb（probe 证据）。 */
        thumb: normThumb(r.thumb),
        patchHeaders: !!P.patchHeaders,
        /* ★ PAGEURL_EXPOSE（2026-10-13，修 C:Saved 根因）：面板 L5310 的条件是
           `site.patchHeaders && site.pageUrl` —— patchHeaders 早就有，但这里从未返回 pageUrl，
           于是 site.pageUrl=undefined → siteHeaders 恒为 null → worker fetch 无 Referer/Origin
           → 抖音这类强制校验 Referer 的 CDN 返回空 → ffmpeg 输出 0 字节 → worker 报 size_short
           → SW 不写 state.downloaded → 面板无 Saved。 */
        pageUrl: String(url || ''),   /* ★ 修：siteFormats(tabId, url) 的参数是 url，不是 pageUrl（原写法 ReferenceError） */
        items: sorted.map((x) => ({
          url: x.url, audio: x.audio || '',
          label: x.label || '', codec: x.codec || '', note: x.note || '',
          // ★ [5t10] 备用镜像（B站 PCDN 轮换主机：mcdn 可用 / edge.mountaintoys 403）。
          //   透传给 UI，开下前由 pickLiveUrl 探活挑一条真正能用的。
          alts: Array.isArray(x.alts) ? x.alts : [],
          audioAlts: Array.isArray(x.audioAlts) ? x.audioAlts : [],
          // ★ 优先用站点/配置给的**真实体积**（Vimeo progressive 的 filesize、
          //   B 站 durl 的 size）；拿不到再用 码率×时长 估算。
          //   原来只有「DASH 配音轨」才保留 size，把 progressive 自带的 filesize 丢了
          //   → 面板只能显示 "Original"，而配置里明明写着多少 MB。
          // size is exact source metadata only. Bitrate-derived values stay estimates
          // so they are not passed as download content_length / Range upper bounds.
          size: Number(x.size) || 0,
          estimatedSize: Number(x.size) ? 0 : estSize(x.label, r.duration),
          bw: Number(x.bw) || 0, audioBw: Number(x.audioBw) || 0,
          h: Number(x.h) || 0, w: Number(x.w) || 0,
          name: (P.filenamePrefix || rule.id) + '-' + (vid || 'video') +
                (labelPart(x.label) ? ' [' + labelPart(x.label) + ']' : '') + '.mp4',
        })),
        parts: (Array.isArray(r.parts) && r.parts.length > 1) ? r.parts : null,   /* 分P 列表（批量全下用）*/
        hint: (P.hintEn || '').replace('{n}', sorted.length),
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 180) };
    }
  }

  /* ---------------- 规则状态 / 手动刷新 ---------------- */
  async function rulesStatus() {
    const rules = R();
    if (!rules) return { ok: false, error: 'rules module missing' };
    const got = await rules.siteRuleFor('');
    const cache = await chrome.storage.local.get(rules.CACHE_KEY).catch(() => ({}));
    const c = cache && cache[rules.CACHE_KEY];
    return {
      ok: true,
      version: got.rules ? got.rules.version : null,
      sites: got.rules ? (got.rules.sites || []).map((s) => s.id) : [],
      cachedAt: c ? c.fetchedAt : 0,
      url: rules.RULES_URL,
    };
  }
  async function rulesReload() {
    const rules = R();
    if (!rules) return { ok: false, error: 'rules module missing' };
    const r = await rules.loadSiteRules(true);
    return { ok: true, version: r.version, sites: (r.sites || []).map((s) => s.id) };
  }

  /* ---------------- 消息入口（供 SW 或其它页面调用） ---------------- */
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const name = msg && msg.msg && msg.msg.name;
    if (name === 'cf_site_formats') {
      const d = (msg.msg.data) || {};
      siteFormats(d.tab_id, d.url).then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    if (name === 'cf_rules_status') { rulesStatus().then(sendResponse); return true; }
    if (name === 'cf_rules_reload') { rulesReload().then(sendResponse); return true; }
  });

  /* ★ capsFor（P1′／S3 站点能力表）：按 URL 取该站的"能力"（目前是 sniffBlock）。
     共享过滤函数（面板的 dropEmptyShells/isSiteAsset）用它替代**写死的站点特征**——
     这样"改一个站"= 改规则表里的一条数据，不碰共享代码，也就不会影响其它站。 */
  async function capsFor(url) {
    try {
      const rules = R();
      const { rule } = await rules.siteRuleFor(url || '');
      const P = (rule && rule.params) || {};
      return {
        id: (rule && rule.id) || '',
        sniffBlock: Array.isArray(P.sniffBlock) ? P.sniffBlock : [],
        /* ★ P1 数据驱动（2026-10-11）：把三段站点逻辑配置透传给面板 ——
           detail（内页判定）/ active（当前视频探针）/ panel（选行·累积）。
           面板里的通用解释器（capsDetail / DATA_ACTIVE_FN / dataPanelFilter）读它们，
           **解释器不含任何站点名** → 站点差异纯数据、可远程下发。
           ⚠️ 漏透传过一次（只有 sniffBlock）→ 数据写了却完全不生效，务必逐键对齐。 */
        captureBlock: P.captureBlock || '',
        detail: P.detail || null,
        active: P.active || null,
        panel: P.panel || null,
        renderMode: P.renderMode || null,
        /* ★ YouTube 加入远程（2026-10-11）：页面元数据探针配置 + 碎片过滤阈值，同样是纯数据 */
        desktop: P.desktop || null,
        pageMeta: P.pageMeta || null,
        fragments: P.fragments || null,
        group: P.group || null,   /* ★ item ②③：分组键配置 */
        titleClean: P.titleClean || null,   /* ★ Facebook：标题清洗 DSL */
        subs: P.subs || null,               /* ★ YouTube：字幕轨探针配置 */
        /* ★ 诊断用透传：hook 的功能路径不经过面板（ISOLATED 桥直接递 MAIN 注入器），
           但缺了它面板读不到 hook.global → 内页探测器无法统计 __cfDYIndex 这类累积索引。 */
        hook: P.hook || null,
        /* ★ PATCHHEADERS_PASSTHROUGH（2026-10-13，修 C:Saved 根因）：
           面板 L5310 用 `site.patchHeaders && site.pageUrl` 决定是否给下载下发 Referer/Origin。
           capsFor 原来两个键都没返回 → siteHeaders 恒为 null → worker fetch 无 Referer/Origin
           → 抖音这类强制校验 Referer 的 CDN 返回空 → ffmpeg 输出 0 字节 → worker 报 size_short
           → SW 不写 state.downloaded → 面板无 Saved。
           AGENTS 明写 capsFor 是"四处同步点"之一："漏透传过一次（只有 sniffBlock）→ 数据写了却完全不生效"。 */
        patchHeaders: !!P.patchHeaders,
        pageUrl: String(url || ''),
        /* ★ COVER_PROBE（2026-10-12）：封面探针配置（global / idRe / path）——
           抖音页面**无 og 标签**，封面只在 __cfDYIndex 里，必须靠这条通路取。 */
        coverProbe: P.coverProbe || null,
        /* ★ EMPTY_HINT_DATA（2026-10-12）：引导文案（{feed,detail,other}）走数据 */
        emptyHint: P.emptyHint || null,
        /* ★ THUMB_TEMPLATE（2026-10-12）：确定性封面地址模板（{id} 占位），如 YouTube 的
           https://i.ytimg.com/vi/{id}/hqdefault.jpg —— 改它不用发版 */
        thumbTemplate: P.thumbTemplate || null,
        /* ★ 引擎 page_feed 通路的判据是 P.apiIndex.global，面板侧也需要它（诊断/门控） */
        apiIndex: P.apiIndex || null,
      };
    } catch (e) { return { id: '', sniffBlock: [] }; }
  }

  window.__cfSite = { siteFormats, rulesStatus, rulesReload, sortItems, capsFor };
  console.log('[cf] 站点取数驱动就绪');
})();
