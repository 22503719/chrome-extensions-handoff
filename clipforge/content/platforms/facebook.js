/* ClipForge · Facebook 平台策略（独立文件）
   ------------------------------------------------------------------
   用户要求（2026-10-09）：「把每一个视频平台分开做一个文件，经常改一个平台其他文件就出问题」；
   用户要求（2026-10-10）：「所有单独的视频平台都要单独一个规则，修改后不影响其他平台」。
   本文件 = **Facebook 相关的全部面板逻辑**；改 Facebook 只动这里，不影响 YouTube/TikTok/抖音等。
   共享面板 clipforge-v3-ui.js 只通过 CFPlatform 调下面这些入口：
     · match(url)                —— 是否 Facebook 页
     · isFeedUrl(url)            —— 是否「竖向视频流页」（reel/watch/video/videos/fb.watch）——
                                    面板据此每 1.2s 跑 activeProbe（probeTtFeed 通道，零共享改动）
     · activeProbe()             —— 在页面 MAIN world 执行：当前在播视频的原始时长（秒）
     · singleFilter(list, ctx)   —— 按「当前视频时长」从媒体池选出当前那条 MPD 行（跟随当前）

   背景（2026-10-10 实测，用户报「Facebook 不显示正确标题，滚动抓不到新视频」）：
     · Reels 滚动后站点规则 inline-dash 仍返回第一份内联 MPD（内联 payload 不更新）→
       面板永远显示第一个视频的档位 + document.title（"(1) Facebook"）当标题；
     · 新视频的 MPD 每滚必拉，由 injected/facebook-api-index.js 抓响应体解析成
       「多档 + caption 标题」入库（mpd_playlist，多 playlist 条目）。
     · 本文件负责**选中当前在播的那一条**（时长 ±0.6s 匹配，取最后入库的）：
       滚到新视频 → 新 MPD 行出现（用户诉求「滚动要抓到新视频」）；
       匹配不到（如主页 feed 非 MPD 流）→ 返回 null 不干预，走站点规则/嗅探原逻辑。
   ------------------------------------------------------------------ */
(function () {
  const CF = window.CFPlatform;
  if (!CF) return;

  const isFbUrl = (url) => /(^|\.)facebook\.com\//i.test(String(url || '')) || /(^|\.)fb\.watch\//i.test(String(url || ''));

  /* 竖向视频流页（面板只对这些页跑 probe 取「当前视频时长」）：
     Reels / Watch / 单视频页；主页/主页 feed 不探（不干预 → 走原逻辑） */
  function isFeedUrl(url) {
    try {
      const u = String(url || '');
      if (!/(^|\.)facebook\.com\//i.test(u) && !/(^|\.)fb\.watch\//i.test(u)) return false;
      return /\/(reel|watch|videos?|share\/[vr])/i.test(u) || /^https?:\/\/[^/]+\/?$/i.test(u) || /fb\.watch\//i.test(u);
    } catch (e) { return false; }
  }

  /* ★ FB_META_NOISE（与 injected/facebook-api-index.js **同口径**，两处必须同步改）：
     容器文本混着 FB 自己的元信息 —— 实测 "… · 推荐帖子 · 9小时前9小时 · 台湾 · caption"
     （「9小时前9小时」是可见时间与 aria 文本粘连）→ 整段是元信息的丢弃，
     段内混排的时间戳 / 分享对象就地删除（保留同段 caption）。 */
  const META_ONLY = /^(推荐帖子|推薦帖子|已赞助|已贊助|Sponsored|约|大約|分享|分享了帖子\d*|分享对象[：:].*|分享對象[：:].*)$/;
  const stripMeta = (s) => String(s)
    .replace(/\d+\s*(分钟|小時|小时|天|周|週|个月|個月|年)前(\s*\d+\s*(分钟|小時|小时|天|周|週|个月|個月|年))?/g, ' ')
    /* 「分享了帖子640718」= FB 分享帖的元信息（实测 "Vivi's Life Journey · 约 · 分享了帖子640718"） */
    .replace(/分享了帖子\d*/g, ' ')
    .replace(/分享对象[：:]\s*(公开|公開|朋友|所有人|只限我)/g, ' ')
    .replace(/分享對象[：:]\s*(公開|朋友|所有人|只限我)/g, ' ')
    .replace(/\s+/g, ' ').trim();

  /* 标题清洗（与 injected/facebook-api-index.js 的 cleanTitleText **同口径**，
     两个 JS 世界各一份，无法共享代码）：
       · 实测原文 "Amparo Mamparo Amparo Mamparo · 原声 江西上饶望仙谷，夜景… 展开"
         —— 作者名在**同一段里**连排两次 → 整段是一个重复短语时折叠（只对第 0 段做）；
         **不要用 `\b`**（对缅甸文等非 ASCII 字母不成立，实测漏折叠）；
       · 「原声」是配音标记、「展开/See more」是按钮、「关注/隐藏翻译」是 UI 噪声；
       · FB 元信息（推荐帖子 / 9小时前9小时 / 分享对象：公开）不是 caption → stripMeta。
     ★ 一致性由测试台**机械校验**：test-fb-title-clean.mjs 用同一批样例同时调
       面板页 window.__cfFbCleanTitle（本文件）与 FB 页 ISOLATED 的 window.__cfFbCleanTitle
       （injected 那份），两份结果必须逐例相同 —— 不靠注释提醒同步。 */
  function cleanTitleText(raw) {
    /* ★ Facebook 数据化（2026-10-11）：优先用规则里的 titleClean 数据（面板侧执行），
       没有配置时落回下面的本地实现（两处必须同口径，由 test-fb-title-clean.mjs 机械校验）。 */
    try {
      const cfg = globalThis.__cfTitleCleanCfg;
      const f = globalThis.__cfTitleCleanRaw;
      if (cfg && typeof f === 'function') return f(raw, cfg);
    } catch (e) {}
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
  try { globalThis.__cfFbCleanTitle = cleanTitleText; } catch (e) {}

  /* MAIN world 探针：当前在播视频的原始时长（秒，保留小数 ±0.6s 匹配）。
     ★ 标题走 id 通道：面板把 probe 的 id 原样传给 singleFilter 的 ctx.activeId ——
       该字段 TikTok 用来传视频 id、FB 不用 id 匹配，正好复用来传 caption 标题
       （零共享改动）。实测唯一非空标题源 = video 容器的 [role="article"] 文本。 */
  function activeProbe() {
    try {
      const vids = [...document.querySelectorAll('video')];
      let v = vids.length ? (vids.find((x) => !x.paused && x.currentTime > 0) || null) : null;
      if (!v) {
        let bestArea = 0;
        for (const x of vids) {
          const r = x.getBoundingClientRect();
          if (r.width < 80 || r.height < 80) continue;
          if (r.top < -r.height || r.top > window.innerHeight) continue;
          const area = r.width * r.height;
          if (area > bestArea) { v = x; bestArea = area; }
        }
      }
      const dur = v ? Number(v.duration) || 0 : 0;
      let title = '';
      try {
        const box = v && (v.closest('[role="article"]') || v.closest('div[class]')?.parentElement);
        const raw = box ? String(box.innerText || '').replace(/\s+/g, ' ').trim() : '';
        if (raw) title = cleanTitleText(raw);
      } catch (e) {}
      return { feed: true, id: title, dur };
    } catch (e) { return { feed: false, id: '', dur: 0 }; }
  }

  /* 选「当前视频」那一行：
     · 候选池 = ctx.pool（共享面板新增的**分支前原始媒体池**——FB 规则命中时
       list 已被 site-items 分支缩成 1 条过期 site 行，池子必须另行传入）；
     · 时长 ±0.6s 匹配（后到 = 最新 reel 胜出）；
     · 必须**含可用 URL 的档位**（上游 mpd 条目是描述符无 URL，会被 usable 丢弃，
       这里也照样排除，避免选中不能下的行）；
     · 标题：媒体自身标题为空/错误（"(1) Facebook"）时用 probe 带回的 caption；
     · 未命中 → null（不干预：站点规则/嗅探原逻辑兜底）。 */
  /* FB_DBG（仅诊断，零功能影响）：把每次策略调用的「输入池 / 探针时长 / 标题 / 选中行」
     挂到面板页 window.__cfFbDbg，用来定位「滚动后不换行 / 标题仍是 (1) Facebook」
     到底卡在探针、池子、还是时长匹配 —— 不写这个就只能靠猜（本项目已因此多轮返工）。 */
  const _dbg = (o) => { try { globalThis.__cfFbDbg = Object.assign({ at: Date.now() }, o); } catch (e) {} };

  /* 池子摘要（诊断用，最多末尾 12 条）：类型 / hash 尾 / 时长 / 标题头 / 是否有可用 URL */
  const _poolSum = (pool) => (Array.isArray(pool) ? pool : []).slice(-12).map((m) => ({
    t: String((m && m.type) || ''), h: String((m && m.hash) || '').slice(-8),
    d: Number((m && m.duration) || 0), ti: String((m && m.title) || '').slice(0, 20),
    u: !!((m && m.playlist) || []).some((p) => {
      const av = p && (p.av || p);
      return !!(p && (p.video || p.audio || (av && (av.video || av.audio))));
    }),
  }));

  function singleFilter(list, ctx) {
    try {
      const c = ctx || {};
      const dur = Number(c.dur) || 0;
      if (!dur) { _dbg({ dur: 0, why: 'no-probe-dur', listN: (list || []).length }); return null; }
      const pool = (Array.isArray(c.pool) && c.pool.length) ? c.pool : (Array.isArray(list) ? list : []);
      /* ★ 标题通道的字段名是 ctx.id（applyPlatformList 转发 probe 的 id 时用的键名；
         activeId 是外层键名，内层不转发——两头都认，别再踩字段名不一致的坑） */
      const title = String(c.id || c.activeId || '').trim();
      /* ★ FRESH_ROW_FIRST（2026-10-10 实测，probe-fb-timeline.mjs 轮0）：
         面板显示的是 "MP4 · Original" 单档 —— 我们自己算出的 1280p/640p 两档就在同一个
         池子里，只是"取最后一条匹配"把 SITE_ROW_PERSIST 落库的 page_feed 站点行选中了。
         feed 页的站点行来自**页面加载时**的内联 MPD（实测滚动后冻结不变、档位也会过期），
         所以先比来源新鲜度，再比可用档位数量，最后同分取更晚入库的（= 最新滚到的那条）。 */
      const rankOf = (m) => {
        const t = String((m && m.type) || '');
        if (t === 'http_playlist') return 3;
        if (t === 'm3u8_playlist' || t === 'mpd_playlist') return 2;
        if (t === 'page_feed') return 0;
        return 1;
      };
      const tiersOf = (m) => ((m && m.playlist) || []).filter((p) => {
        const av = p && (p.av || p);
        return !!(p && (p.video || p.audio || (av && (av.video || av.audio))));
      }).length;
      let cur = null;
      for (const m of pool) {
        const md = Number(m && m.duration) || 0;
        if (!(md > 0 && Math.abs(md - dur) <= 1.5)) continue;
        if (!tiersOf(m)) continue;                // 上游 mpd 条目是描述符无 URL → 不能下，排除
        if (!cur) { cur = m; continue; }
        const a = rankOf(m) * 1000 + tiersOf(m) * 10;
        const b = rankOf(cur) * 1000 + tiersOf(cur) * 10;
        if (a >= b) cur = m;                      // >=：同分取更晚入库的 = 最新滚到的 reel
      }
      if (!cur) { _dbg({ dur, title: title.slice(0, 30), why: 'no-dur-match', pool: _poolSum(pool) }); return null; }
      if (title && (!cur.title || /^(?:\(\d+\)\s*)?Facebook$/i.test(cur.title))) cur.title = title;
      _dbg({ dur, title: title.slice(0, 30), why: 'hit', pool: _poolSum(pool),
        pick: { t: String(cur.type || ''), h: String(cur.hash || '').slice(-8), d: Number(cur.duration) || 0 } });
      return { list: [cur], hit: true };
    } catch (e) { return null; }
  }

  CF.register({
    id: 'facebook',
    match: isFbUrl,
    /* ★ Facebook 全数据化（2026-10-11）：needsActive / isFeedUrl / activeProbe / singleFilter
       四段 JS **已搬成规则数据**（facebook 条目的 active / panel / titleClean）：
         · 探针        → active.sources[0].from='video'（挑正在播/面积最大的视频，取原始标题文本）
         · 探针门控    → panel.needsActivePath（/reel|watch|videos/ 或 fb.watch）
         · 选行        → panel.mode='pickByDuration'（时长 ±0.6s + 档位排名 + 标题兜底）
         · 标题清洗    → titleClean DSL（面板侧执行，本文件的 cleanTitleText 只在无配置时兜底）
       执行者是引擎里不含站点名的通用解释器。改 Facebook 只改规则 JSON → 远程发版。 */
  });
})();
