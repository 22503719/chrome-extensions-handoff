/* ClipForge · TikTok 平台策略（独立文件）
   ------------------------------------------------------------------
   用户要求（2026-10-09）：「把每一个视频平台分开做一个文件，经常改一个平台其他文件就出问题」。
   本文件 = **TikTok 相关的全部面板逻辑**；改 TikTok 只动这里，不会碰到 YouTube/其它站。
   共享面板 clipforge-v3-ui.js 只通过 CFPlatform 调下面这些入口：
     · match(url)                —— 是否 TikTok 页
     · isFeedUrl(url)            —— 是否是「列表/feed 页」（非视频详情、非直播）
     · groupKeyFirst(m)          —— 分组首要键：feed 条目彼此独立，各占一行
     · singleFilter(list, ctx)   —— 竖向单条 feed（推荐页）只留当前在播那一条
     · activeProbe()             —— 在页面 MAIN world 执行的探针（读当前在播条目 id）
     · feedHash(id)              —— feed 媒体 hash（与 SW 侧算法必须一致）
   ------------------------------------------------------------------ */
(function () {
  const CF = window.CFPlatform;
  if (!CF) return;

  const isTtUrl = (url) => /(^|\.)tiktok\.com\//i.test(String(url || ''));
  /* 列表页（feed）= TikTok 的**非视频详情、非直播**页（首页 / foryou / explore …）。
     这类页面的 URL 里没有 video id，规则取不到单条；数据在 /api/…/item_list/ 的 JSON 里。 */
  function isFeedUrl(url) {
    try {
      const u = new URL(String(url || ''));
      if (!/(^|\.)tiktok\.com$/i.test(u.hostname)) return false;
      if (/\/video\/\d{6,}/.test(u.pathname)) return false;
      if (/\/live(\/|$)/i.test(u.pathname)) return false;
      return true;
    } catch (e) { return false; }
  }

  /* ★ TT_SINGLE 配套：与 service/main-v2.js 里同名函数**必须逐字一致**
     （feed 媒体的 hash 就是 media_hash_feed_ + numericHash(item.id)）。 */
  function numericHash(str) {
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
  const feedHash = (id) => 'media_hash_feed_' + numericHash(String(id || ''));

  /* ★ TT_DETAIL_PASS（用户：「首次打开视频对不上」）：TikTok 的视频详情页是**浮在 feed 之上的模态**，
     竖形容器 [data-e2e="recommend-list-item-container"] 仍然在 → feed 判定为真，
     于是"滚过的条目"那套被套到详情页上，**盖掉了站点规则按 URL id 取到的正确那一行**。
     原版语义（ext-ytt/popup.js L1016）：详情页只认 URL 的 /video/(\d{6,})，用 itemStruct.id 校验。
     → 详情页一律不参与 feed 过滤。 */
  const isDetailUrl = (u) => /\/video\/\d{6,}/.test(String(u || '')) || /[?&]modal_id=\d{6,}/.test(String(u || ''));
  /* ★ TT_GRID_URL：只有网格浏览页（/explore）才允许"累积几十行"；其余 feed 页（/、/foryou…）都是竖向单条。
     按 URL 兜底的原因：未登录/选择器变化时探针可能找不到竖形容器（feed=false），
     若此时放行就会退回几十行（实测 26~28 行）。 */
  const isGridUrl = (u) => /\/explore(\/|$)/i.test(String(u || ''));
  try { window.__cfTtIsDetail = isDetailUrl; window.__cfTtIsGrid = isGridUrl; } catch (e) {}   /* 测试钩子 */

  /* ★ FEED_NO_MERGE：feed 条目（type=page_feed）是**彼此独立的视频**，
     不能因为标题相同就并成一行（实测 30 条 feed 被并成 1 行）。各占一行。 */
  /* ★ TT_DETAIL_TOP（2026-10-11 真机实测）：详情页当前视频必须始终在**第一行**。
     面板渲染按 (rank, discovery_timestamp_ms 倒序) 排（clipforge-v3-ui.js FEED_NEW_TOP），
     而 feed 条目的 __realTitle 为空 → 同 rank → 纯按时间倒序；当前视频时间戳不是最新时
     就会被相关视频挤下去（真机实测首行是别的视频，用户会"对不上"）。
     这里把它提到最新，每次 tick 都保证在最前。 */
  function bumpTop(arr) {
    const now = Date.now();
    for (const m of (arr || [])) {
      try {
        m.discovery_timestamp_ms = now;   /* 回写 SW 侧字段（下一 tick 仍最新） */
        m.ts = now;                       /* ★ 面板排序实际用的是 m.ts（readMedia 在 singleFilter 之前折算好） */
      } catch (e) {}
    }
    return arr;
  }

  function groupKeyFirst(m) {
    if (String((m && m.type) || '') === 'page_feed') return 'feed:' + String((m && m.hash) || '');
    return '';
  }

  /* ★ TT_SINGLE（用户 2026-10-09：「tiktok 推荐页一打开就出现很多，但是推荐页是单页视频」
     「你到滚动没有生效，修复一下」）：
     推荐页是**全屏单条**竖向 feed —— 同一时刻只有 1 个 <video> 在播。
     这种页面把预加载的一堆条目（实测 38~44 行）全列出来是错的：用户滑十几条，面板一动不动。
     做法：只显示「当前在播」那一条 —— 滑动 = 当前条目变 → 面板跟着变。
     ctx = { feed, id, tabId, lastHit }；返回：
       { list, hit:true } 匹配到当前条目（调用方应记下 lastHit）
       { list }           落空但用上一条顶住（切换瞬间 / 新条目还没入库）
       null               本策略不处理（不是竖向单条 feed，或没有可顶住的条目） */
  /* 契约（三类 URL）：
       · 详情页（/video/<id> 或 ?modal_id=<id>）→ 不参与 feed 过滤（交站点规则，原版语义）
       · 竖向 feed（/、/foryou…）→ 开局 1 行（当前在播）；每滑一条 +1；只增不减；匹配不到留已滚过的；
                                  一条都没有 → 空态 + 提示；**任何情况都不铺整表**
       · 网格页（/explore）→ 不处理，按原样累积
     ctx = { url, feed, probed, needsActive, id, dur, tabId, seen }
     返回 { list, hit?, seen? }（list 允许为空数组 = 读取中）或 null（本策略不处理） */
  function singleFilter(list, ctx) {
    const c = ctx || {};   /* ⚠️ 必须先定义再读 c.url：曾写成先读后定义（TDZ），
                              异常被上层 try/catch 吞掉 → 过滤整段失效 → 面板变几十行 */
    /* 按 hash 去重（详情页与 feed 分支共用，故上移到这里） */
    const dedupe = (items) => {
      const s = new Set(); const out = [];
      for (const m of (items || [])) { const h = String((m && m.hash) || ''); if (!h || s.has(h)) continue; s.add(h); out.push(m); }
      return out;
    };
    /* 详情页：**强制单条**。三选一：
         ① 站点规则取到了（hash 形如 site:xxx）→ 只留它；
         ② 否则按 URL 里的视频 id 匹配 feed 条目；
         ③ 都没取到 → 空态 + 提示。
       ⚠️ 绝不能放行整表：实测站点规则失败时（v1.0.159 的"规则失败回退嗅探"），
          详情页会倒出 54 条 feed 条目（用户报「首次打开视频对不上」）。 */
    if (isDetailUrl(c.url)) {
      const arr0 = list || [];
      const siteRows = arr0.filter((m) => String((m && m.hash) || '').startsWith('site:'));
      /* ★ TT_DETAIL_ACC（2026-10-11，**用户原话**：「进入只有一条，滚动一条就增加一条放到最前」）：
         详情页 = **当前视频 + 滚过的**：进入时 1 条；每滚到下一个视频累积 +1，且新的在最前。
         ⚠️ 不是"把相关视频一次全列出来" —— 那是 46 found 全屏洪泛（v1.0.198 的方向错了，已回退 v1.0.203）。
         ⚠️ 也不能放行整表 —— 规则失败时详情页会倒出 54 条 feed（用户报「首次打开视频对不上」）。
         累积来源：ctx.seen（面板把上一轮 list 回传，见 clipforge-v3-ui.js 的 TT_SEEN / state.ttSeen）。 */
      const seen = dedupe(c.seen);
      let cur = siteRows[0] || null;
      if (!cur) {
        const mm = /(?:video\/|modal_id=)(\d{6,})/.exec(String(c.url || ''));
        if (mm) {
          const wantH = feedHash(mm[1]);
          cur = arr0.filter((m) => String((m && m.hash) || '') === wantH)[0] || null;
        }
      }
      if (cur) {
        bumpTop([cur]);                          /* 当前视频永远在最前（面板按时间倒序排） */
        const merged = dedupe([cur, ...seen]);   /* 当前在最前 + 滚过的 */
        return { list: merged, hit: true, seen: merged };
      }
      if (seen.length) return { list: seen, seen };
      return { list: [] };
    }
    /* 探针还没就本标签页答复：需要"当前条目"的页面先显示空（读取中），绝不铺整表 */
    if (!c.probed) return c.needsActive ? { list: [] } : null;
    /* 网格页：按原样累积（用户此前明确要求"滚动要增加到面板"） */
    if (!c.feed && isGridUrl(c.url)) return null;
    /* 其余 feed 页（含探针没找到竖形容器的情形）仍按"竖向单条"处理 */
    /* TT_GROW_ON_SCROLL（用户：「滚动的时候必须要增长条数」）：滚过的每一条都留下，新的排最前 */
    const seen = dedupe(c.seen);
    const arr = list || [];
    let cur = null;
    if (c.id) { const hit = arr.filter((m) => String((m && m.hash) || '') === feedHash(c.id)); if (hit.length) cur = hit[0]; }
    if (!cur) {
      /* 时长兜底：探针拿到的 id 还没入库时，用同刻读到的播放器时长（±2s）匹配 */
      const d = Number(c.dur) || 0;
      if (d > 0) {
        const by = arr.filter((m) => { const md = Number(m && m.duration) || 0; return md > 0 && Math.abs(md - d) <= 2; });
        if (by.length) cur = by[0];
      }
    }
    if (cur) { const merged = dedupe([cur, ...seen]); return { list: merged, hit: true, seen: merged }; }
    if (seen.length) return { list: seen };
    return { list: [] };
  }

  /* MAIN world 探针：读「当前在播」条目的 item id。
     DOM 里没有 /video/ 链接、URL 也没有 modal_id → 只能从 React fiber 里取
     （实测 memoizedProps/memoizedState 里有形如 id=7691333418646375688 的 item id）。
     必须在 MAIN world 执行（fiber 挂在页面 JS 的对象上，ISOLATED world 读不到）。
     同时回报「本页是不是竖向单条 feed」——靠容器是否存在；不是就不过滤。 */
  function activeProbe() {
    try {
      const cards = [...document.querySelectorAll('[data-e2e="recommend-list-item-container"]')];
      if (!cards.length) return { feed: false, id: '' };
      for (const c of cards) {
        const v = c.querySelector('video');
        if (!v || v.paused || !(v.currentTime > 0)) continue;
        const k = Object.keys(c).find((x) => x.startsWith('__reactFiber$'));
        let node = k ? c[k] : null, hops = 0;
        const seen = new Set();
        const scan = (o) => {
          if (!o || typeof o !== 'object' || seen.has(o)) return '';
          seen.add(o);
          for (const kk of Object.keys(o)) {
            if (/^(id|itemId|awemeId|videoId|item_id)$/i.test(kk)) {
              const val = o[kk];
              if (typeof val === 'string' && /^\d{8,}$/.test(val)) return val;
            }
          }
          return '';
        };
        while (node && hops < 30) {
          const hit = scan(node.memoizedProps) || scan(node.memoizedState) || scan(node.pendingProps);
              /* 顺带把"正在播这条"的时长带回去：feed 条目晚一拍入库时用时长兜底匹配 */
              if (hit) return { feed: true, id: hit, dur: Number(v.duration) || 0 };
          node = node.return; hops++;
        }
      }
      return { feed: true, id: '', dur: 0 };
    } catch (e) { return { feed: false, id: '', err: String(e).slice(0, 60) }; }
  }

  CF.register({
    id: 'tiktok',
    match: isTtUrl,
    /* ★ item ②（2026-10-11）：needsActive / isFeedUrl / groupKeyFirst / singleFilter / activeProbe
       五段 JS **已全部搬成规则数据**（tiktok 条目的 detail / active(fiber) / panel / group）：
         · 内页判定      → detail{path,query}
         · 当前条目探针  → active.sources[0].from='fiber'（容器/键名/正则/跳数全在数据里）
         · 选行与累积    → panel{mode,passthroughPath,needsActiveWhen,currentBy,currentByDetail,feedHashPrefix}
         · 分组键        → group.firstByType
       执行者是引擎里不含站点名的通用解释器（capsDetail / DATA_ACTIVE_FN / dataPanelFilter /
       needsActiveOf / keyOf 的数据分支）。改 TikTok 只改规则 JSON → 远程发版，不用发版扩展。 */
    /* ★ EMPTY_HINT_DATA（2026-10-12）：原 TT_EMPTY_HINT 的三个分支已搬进规则数据
       （params.emptyHint {feed,detail,other}）→ 改文案只改 JSON + 远程发版，不用发版扩展。
       语义不变：feed 页提示"只跟随当前那条"，详情页提示"档位还没取到"，其它页不提示。 */
    feedHash,
  });
})();
