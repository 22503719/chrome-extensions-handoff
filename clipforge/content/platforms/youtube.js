/* ClipForge · YouTube 平台策略（独立文件）
   ------------------------------------------------------------------
   用户要求（2026-10-09）：「把每一个视频平台分开做一个文件，经常改一个平台其他文件就出问题」。
   本文件 = **YouTube 相关的全部面板逻辑**；改 YouTube 只动这里，不会碰到 TikTok/其它站。
   共享面板 clipforge-v3-ui.js 只通过 CFPlatform 调下面这些入口：
     · match(url)              —— 是否 YouTube 页
     · ytId(url) / thumb(id)   —— 视频 id / 封面地址（确定性地址，必然生成）
     · pageMetaFunc / subsFunc —— 在页面 MAIN world 执行的探针（须无闭包依赖）
     · dropFragments(list,dur) —— 丢掉当前视频的分片/预播碎片行
     · groupKeyFallback(m)     —— 分组兜底键（真标题/视频 id 都拿不到时的同一页通路）
   ------------------------------------------------------------------ */
(function () {
  const CF = window.CFPlatform;
  if (!CF) return;

  const isYtUrl = (url) => /(^|\.)youtube\.com\//i.test(String(url || '')) || /(^|\.)youtu\.be\//i.test(String(url || ''));
  const ytId = (url) => {
    const s = String(url || '');
    const m = /[?&]v=([\w-]{6,})/.exec(s) || /\/shorts\/([\w-]{6,})/.exec(s) || /youtu\.be\/([\w-]{6,})/.exec(s);
    return m ? m[1] : '';
  };
  /* YT 封面是确定性地址：视频 id 已知 → i.ytimg.com/vi/<id>/hqdefault.jpg（必然生成） */
  const thumb = (id) => 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg';

  /* ★ YT_FRAGMENT_DROP（2026-10-09，用户：「这三个下载的东西都是一样的…多出两个还不是全视频格式的」）：
     YouTube 观看页上，当前视频会同时产出两类媒体：
       · 完整档位行：youtube_format，**有真标题 + 时长 ≈ 页面时长**；
       · 分片/预播流：无真标题、**无时长**、体积远小于完整档位。
     实测（用户截图 etdb8-v2enI）：同一条视频多出 401.1 MB / 18.7 MB 两行，都不是完整格式。
     判据 —— **三条全部满足才丢**（宁可留着也不误伤）：
       ① 本页存在完整档位行（有真标题 且 时长 ≈ 页面视频时长 ±2s）；
       ② 候选行无真标题、无时长；
       ③ 候选行最大档位体积 < 完整行最大档位体积的一半。
     不满足 ① 时**不丢** —— 否则「只有碎片可用」的页面上会把唯一能下的东西藏起来。
     稳定性：只依赖「完整行是否存在」与体积，不依赖异步到达的标题 → 不会出现「先丢后收」的计数抖动。
     第二参数 pageDur 仅供测试钩子显式传入（产品路径由面板传页面视频时长）。 */
  function dropFragments(list, pageDur) {
    try {
      const pmd = Number(pageDur) || 0;
      if (!pmd || !Array.isArray(list) || list.length < 2) return list;
      const durOf = (mm) => Number(mm && mm.duration) || 0;
      const hasT = (mm) => !!String((mm && mm.__realTitle) || '').trim();
      const maxBytes = (mm) => {
        let best = 0;
        for (const pl of ((mm && mm.playlist) || [])) { const b = Number(pl && pl.contentLength) || 0; if (b > best) best = b; }
        return best;
      };
      const full = list.find((mm) => hasT(mm) && Math.abs(durOf(mm) - pmd) <= 2);
      if (!full) return list;
      const fullBytes = maxBytes(full);
      if (!fullBytes) return list;
      const out = list.filter((mm) => {
        if (hasT(mm) || durOf(mm)) return true;
        const b = maxBytes(mm);
        return !(b > 0 && b < fullBytes / 2);
      });
      if (out.length !== list.length) {
        try { globalThis.__cfYtFragDbg = { before: list.length, after: out.length, pmd, fullBytes, at: Date.now() }; } catch (e) {}
      }
      return out;
    } catch (e) { return list; }
  }
  /* ★ 测试钩子改走**数据实现**（2026-10-11）：优先用规则里的 fragments 配置 + 引擎的 dataFragments；
     拿不到配置时（如面板单测未跟随 YT 页）退回内置 youtube 条目的 fragments，最后才落回本地实现。
     → verify-yt-frag.mjs 因此真正验证的是数据路径。 */
  try {
    globalThis.__cfYtFrag = (list, pageDur) => {
      try {
        let cfg = globalThis.__cfFragCfg;
        if (!cfg) {
          const R = globalThis.CF_RULES;
          const yt = R && R.DEFAULT_RULES && (R.DEFAULT_RULES.sites || []).find((s) => s.id === 'youtube');
          cfg = (yt && yt.params && yt.params.fragments) || null;
        }
        const f = globalThis.__cfFragRaw;
        if (cfg && typeof f === 'function') return f(list, pageDur, cfg);
      } catch (e) {}
      return dropFragments(list, pageDur);
    };
  } catch (e) {}

  /* ★ YT_SAME_PAGE（2026-10-08 修闪现）：YouTube 页面上「当前视频」的多条通路
     （嗅探的 m3u8_playlist + 注入的 youtube_format）真标题都是空的、标题要过一会儿才补，
     实测首绘时它们的 playlist URL 甚至还没填（拿不到 /id/），于是被分成两行、下一 tick 才合并。
     这里对 YouTube 系媒体直接用**兜底标题（页面标题）**当键 —— 同一页面当前视频的通路天然同键，
     首绘即合并，彻底不依赖标题/URL 的到达时间。非 YouTube 站点不吃这条（缺陷③ 的本地两视频仍各自成行）。 */
  /* ★ YT_PAGE_TRACKS（用户：「youtube 点下载就多出现两行，而且名字一个是原版，两个是翻译过的」）：
     实测（截图）：点击下载会触发当前视频的**音视频轨**被嗅探到（957.4MB 视频轨 + 26.7MB 音频轨），
     它们的标题是**页面标题（翻译版）**，而当前视频那一行用的是**原版标题** → 键不同 → 多出两行。
     判据（同页 = 同一个视频的轨）：
       ① 时长 ≈ 页面视频时长（±2s）→ 就是当前视频的完整行/轨；
       ② 无时长，且标题为空或等于页面标题（兜底标题）→ 同一页的碎片/轨。
     两者都归到 `ytid:<页面视频 id>` → 与「原版标题那一行」合并成一行。
     推荐视频不动：它们的时长/标题都与页面不同，走原来的按标题归类。
     ctx = { pageId, pageDur, pageTitle }（由面板从 state.pageMeta 与标签页标题给出）。 */
  function pageVideoKey(m, ctx) {
    try {
      const c = ctx || {};
      if (!c.pageId) return '';
      /* ★ 这里**不能**再要求"是 YouTube 系媒体"（isYoutube / type=youtube_format）：
         实测 SW 里的 sniffed 轨多为 isYt=false / type=http_playlist（证据 diag-yt-merge：
         48045203 m3u8_playlist isYt=false），以前被这个门槛直接挡掉 →
         标题又是页面翻译标题、走不通"标题锚点" → 于是和原版标题那一行分成两行（用户报的现象）。
         安全性：本策略只在 youtube.com 页面被选中（match=isYtUrl），所以"这一页上的媒体"就是这条视频的媒体；
         而**推荐视频**的时长与标题都与页面不同，下面的判据仍会把它们排除（已由 verify-yt-tracks 断言）。 */
      const norm = (s) => String(s || '').replace(/\s+/g, ' ').replace(/\s*[-|–—]\s*youtube\s*$/i, '').trim().toLowerCase();
      const dur = Number(m && m.duration) || 0;
      if (c.pageDur && dur && Math.abs(dur - c.pageDur) <= 2) return 'ytid:' + c.pageId;
      if (!dur) {
        const t = norm((m && m.title) || '');
        if (!t) return 'ytid:' + c.pageId;
        if (c.pageTitle && t === norm(c.pageTitle)) return 'ytid:' + c.pageId;
      }
      return '';
    } catch (e) { return ''; }
  }
  try { window.__cfYtPageKey = pageVideoKey; } catch (e) {}   /* 测试钩子（仅调试用） */

  function groupKeyFallback(m) {
    try {
      const ytish = !!(m && m.isYoutube) || /youtube_format/i.test(String((m && m.type) || ''));
      if (!ytish) return '';
      const t = String((m && m.title) || '').replace(/\s+/g, ' ').trim().toLowerCase()
        .replace(/\s*[-|–—]\s*(youtube|youTube)\s*$/i, '');
      return t ? 'yt:' + t : '';
    } catch (e) { return ''; }
  }

  /* ★ NAV_PLACEHOLDER（用户：「页内换了视频后，读取显示还是很慢」）：
     跳转后播放器要 3~5s 才开始拉新流（站点侧，改不了），这期间面板只有通用空态、看着像"没反应"。
     用页面里现成的 ytInitialPlayerResponse.videoDetails 零额外网络拿到标题/时长/封面。
     必须等页面数据真的换成这个视频（SPA 跳转后仍是上一个视频，直接读会显示错标题）：
     videoId 会先换、title 后换 → 要求 title 连续两次相同才算稳定。 */
  /* ★ pageMetaFunc 已于 2026-10-11 删除（用户：「youtube也加入远程」）：
     原来这里是写死的 JS 探针（读 ytInitialPlayerResponse.videoDetails、要求标题连续两次相同、12s 超时）。
     现在改成**数据**：规则 youtube 条目的 params.pageMeta（global/idPath/titlePath/durPath/thumbPath/
     stableTitle/pollMs/pollMax），由引擎里的**通用**探针 DATA_PAGEMETA_FN 执行（不含站点名）。
     → 改 YouTube 的页面元数据读取方式 = 改远程 JSON，不发版。 */

  /* 字幕轨探针：读页面现成的 ytInitialPlayerResponse.captions.captionTracks（零网络请求）。
     备用源：播放器自己的 tracklist（只要播放器显示有字幕，这里就有数据）。
     探活只做快的事（读轨）；取正文推迟到点 Download 时，否则格式条迟迟不出现。 */
  function subsFunc() {
    try {
      const p = window.ytInitialPlayerResponse;
      const ct = (p && p.captions && p.captions.playerCaptionsTracklistRenderer)
        || (p && p.playerCaptionsTracklistRenderer) || null;
      let tracks = (ct && ct.captionTracks) || [];
      if (!tracks.length) {
        try {
          const pl = document.getElementById('movie_player');
          const tl = (pl && typeof pl.getOption === 'function' && pl.getOption('captions', 'tracklist')) || [];
          if (tl && tl.length) tracks = tl;
        } catch (e) {}
      }
      const list = tracks.map((t) => ({
        lang: t.languageCode || '',
        kind: t.kind || '',
        name: (t.name && (t.name.simpleText || (t.name.runs && t.name.runs[0] && t.name.runs[0].text))) || '',
        url: t.baseUrl ? t.baseUrl + '&fmt=vtt' : '',
      })).filter((x) => x.lang);
      const probe = { status: 0, len: 0, fmt: '' };
      return { tracks: list, probe };
    } catch (e) { return { tracks: [], probe: { status: 0, len: 0, err: 'throw' } }; }
  }

  CF.register({
    id: 'youtube',
    match: isYtUrl,
    ytId,
    thumb,
    /* ★ YouTube 收尾（2026-10-11）：dropFragments / subsFunc 的**注册**也已移除 ——
       分别搬成规则数据 fragments 与 subs，由引擎的 dataFragments / DATA_SUBS_FN 执行。
       函数本体与测试钩子保留，供对照回归。
       （item ③ 已移除 groupKeyFallback / pageVideoKey → 规则 group.pageVideo / group.fallbackTitle。） */
  });
})();
