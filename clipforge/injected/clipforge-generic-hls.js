/* ============================================================================
 * ClipForge Studio — 通用 HLS/DASH 站点适配器
 * ----------------------------------------------------------------------------
 * 用途：给「尚无专用注入脚本」的站点提供开箱即用的媒体发现能力。
 *       只要站点播放 HLS(m3u8) 或 DASH(mpd)，本脚本即可发现并上报。
 *
 * 原理：在 ISOLATED world 中监听 PerformanceResourceTiming，
 *       抓取页面真实发出的 .m3u8 / .mpd 请求（这是播放器一定会发的），
 *       解析出各个清晰度，组装成扩展认识的 Media 结构后上报。
 *
 * 与专用注入脚本的分工：
 *   - 本脚本：覆盖所有 HLS/DASH 站点（通用、零维护）
 *   - 专用脚本：需要读页面内存 / 处理加密 / 特殊鉴权的站点
 *
 * 协议（见 docs/API.md §4）：
 *   chrome.runtime.sendMessage({ msg: {name:"on_media", data:{tab_id, media}}, channel: 1 })
 * ========================================================================== */
(() => {
  'use strict';
  if (window.__clipforgeGenericInstalled) return;
  window.__clipforgeGenericInstalled = true;

  const CHANNEL_CONTENT_TO_SERVICE = 1;
  const seen = new Set();          // 已上报的 master url，避免重复
  const reported = new Map();      // master url -> media hash

  // ---- serde 包装器（扩展的 Te() 严格校验，格式必须精确） ----
  const P = (v) => ({ __serde_tag: 'primitive', __serde_val: v });
  const U = (v) => ({ __serde_tag: 'url', __serde_val: v });
  const NONE = { __serde_tag: 'none' };
  const SOME = (v) => ({ __serde_tag: 'some', __serde_val: v });
  const HEADERS = (list) => ({ __serde_tag: 'headers', __serde_val: list });
  const OBJ = (val) => ({ __serde_tag: 'object', __serde_val: val });
  const ARR = (val) => ({ __serde_tag: 'array', __serde_val: val });

  /** 生成 media_hash_<n>（扩展只校验格式为数字，不校验来源） */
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

  // URL 归一化。
  // 不能只靠 new URL(u, base)：它会把明显非法的输入（如 "ht!tp://bad url"）
  // 当成相对路径，解析出一个「看起来合法」的 URL，导致垃圾字符串被当作
  // 媒体地址上报（test-adapter-units.mjs 已复现）。故先做显式校验：
  //   1) 含空白 -> 非法
  //   2) 带协议头但不是 http/https（如 data:、blob:、javascript:）-> 非法
  //   3) 解析后协议仍非 http/https -> 非法
  // ★ base 必须是**播放列表自身的 URL**，不能默认用 location.href。
  //   HLS 规范：播放列表里的 URI 相对**该播放列表**解析，不是相对页面。
  //   实测踩过：页面在 /、master 在 /stream/master.m3u8、变体行写 "720p/index.m3u8"，
  //   按页面解析得到 /720p/index.m3u8 → 404（真实站点上就是整条流下不下来）。
  const abs = (u, base) => {
    const s = String(u == null ? '' : u).trim();
    if (!s || /\s/.test(s)) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:/i.test(s)) return null;
    try {
      const r = new URL(s, base || location.href);
      if (r.protocol !== 'http:' && r.protocol !== 'https:') return null;
      return r.href;
    } catch { return null; }
  };

  // ---- m3u8 主清单解析：提取各清晰度 ----
  function parseMasterM3u8(text, masterUrl) {
    const entries = [];
    const lines = text.split(/\r?\n/);
    let pending = null;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const a = line.slice(line.indexOf(':') + 1);
        // 属性解析。
        // 注意：原实现用 [^",]+ 排除逗号，导致 CODECS="avc1.x,mp4a.y" 这种
        // 多 codec 值（标准 HLS 的常态）解析失败 -> codecs=null ->
        // 视频变体被误判为纯音频 -> 音视频配对错乱。
        // 改为：带引号时取引号内全部内容（可含逗号），不带引号时取到逗号或行尾。
        const attr = (k) => {
          const quoted = new RegExp(k + '="([^"]*)"').exec(a);
          if (quoted) return quoted[1];
          const bare = new RegExp(k + '=([^,]+)').exec(a);
          return bare ? bare[1].trim() : null;
        };
        pending = {
          bandwidth: parseInt(attr('BANDWIDTH') || '0', 10) || null,
          resolution: attr('RESOLUTION') || null,
          codecs: attr('CODECS') || null,
          frameRate: parseFloat(attr('FRAME-RATE') || '') || null,
        };
      } else if (!line.startsWith('#') && pending) {
        // 基准用 masterUrl（该播放列表自身的地址），不能用页面地址
        const url = abs(line, masterUrl);
        if (url) entries.push({ ...pending, url });
        pending = null;
      } else if (line.startsWith('#') && pending) {
        // STREAM-INF 与变体 URL 之间可能夹着其它标签
        // （如 #EXT-X-I-FRAME-STREAM-INF / #EXT-X-SESSION-DATA / #EXT-X-START）。
        // 这些标签本身不是变体 URL，应跳过并**保留 pending**，
        // 继续等待真正的变体 URL 行。
        // 注意：不能在这里清掉 pending，否则该变体会被静默丢弃。
        continue;
      }
    }
    // 有些站点 master 直接就是媒体清单（无 STREAM-INF），此时交给扩展按单流处理
    return entries;
  }

  /** 解析 m3u8 得到主播放 URL（无 master 时的兜底） */
  function firstVariantFrom(text, masterUrl) {
    const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF:') && lines[i + 1] && !lines[i + 1].startsWith('#')) return abs(lines[i + 1], masterUrl);
    }
    return masterUrl;
  }

  async function handleM3u8(url) {
    if (seen.has(url)) return;
    seen.add(url);
    let text = '';
    try {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) { seen.delete(url); return; }
      text = await res.text();
    } catch { seen.delete(url); return; }

    if (!text.includes('#EXTM3U')) { seen.delete(url); return; }

    const variants = parseMasterM3u8(text, url);
    const isMaster = variants.length > 0;
    // 单流媒体清单：用一个变体代表它
    const list = isMaster
      ? variants
      : [{ bandwidth: null, resolution: null, codecs: null, url: firstVariantFrom(text, url) }];

    // 音视频配对：HLS master 里常见「纯视频变体 + 纯音频变体」。
    // 取码率最高的纯音频变体，配给每个视频变体（扩展侧再按 preferred_audio_languages 选轨）。
    const VIDEO_CODEC = /\bavc\d|\bhev\d|\bvp9|\bav01/;
    const audioOnly = list.filter((v) => !VIDEO_CODEC.test(v.codecs || '') && v.url);
    const bestAudio = audioOnly.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0] || null;

    const playlist = list
      .filter((v) => v.url)
      .map((v) => {
        const [w, hgt] = (v.resolution || '').split('x').map((n) => parseInt(n, 10)).filter(Boolean);
        const isVideoVariant = VIDEO_CODEC.test(v.codecs || '');
        // 视频变体：音轨指向 bestAudio（无纯音频变体时退回自身，交由扩展自行解析）
        // 纯音频变体：video 指向自身，作为「下载音频」的可选项
        const audioUrl = isVideoVariant ? (bestAudio ? bestAudio.url : v.url) : v.url;
        const videoUrl = isVideoVariant ? v.url : v.url;
        return OBJ({
          audio_language: NONE,
          av: OBJ({ audio: U(audioUrl), video: U(videoUrl) }),
          // 扩展的 demuxer 决定用哪套解复用器：avc/mp4a 走 mp4，其余走 webm
          demuxer: P(/\bavc\d|\bmp4a/.test(v.codecs || '') ? 'mp4' : 'webm'),
          quality: OBJ({
            bitrate: v.bandwidth ? SOME(P(v.bandwidth)) : NONE,
            size: hgt ? SOME(OBJ({ height: P(hgt), width: P(w || 0) })) : NONE,
          }),
        });
      });

    if (!playlist.length) { seen.delete(url); return; }

    // DRM 检测：#EXT-X-KEY 按 HLS 规范写在**媒体清单**里，master 里通常没有。
    // 所以除了看 master 本身，还要探测最高档变体的媒体清单。
    // 正确排除 AES-128（那是普通加密，不是 DRM，能正常下载）。
    // DRM 检测：#EXT-X-KEY 按 HLS 规范写在**媒体清单**里，master 里通常没有。
    // 因此除看 master 本身，还要探测最高档变体的媒体清单。
    // 正确排除 AES-128（那是普通加密，不是 DRM，能正常下载）。
    const MASTER_DRM = /#EXT-X-KEY:[^\r\n]*SAMPLE-AES/.test(text);
    let hasDrm = MASTER_DRM;
    if (!hasDrm) {
      try {
        const topVariant = list
          .filter((v) => v.url)
          .sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
        if (topVariant) {
          const r = await fetch(topVariant.url, { credentials: 'include' });
          if (r.ok) {
            const mt = await r.text();
            hasDrm = /#EXT-X-KEY:[^\r\n]*SAMPLE-AES/.test(mt);
          }
        }
      } catch { /* 探测失败按未加密处理，扩展在下载阶段仍会自行校验并报错 */ }
    }

    const _thumb = __cfPickThumb();
    const media = {
      cache: P('default'),
      discovery_timestamp_ms: P(Date.now()),
      duration: P(estimateDuration(text)),
      filename: NONE,
      has_drm: P(hasDrm),
      hash: P(`media_hash_${hashOf(url)}`),
      initiator: SOME(U(location.href)),
      is_youtube: P(false),
      master_url: U(url),
      playlist: ARR(playlist),
      preferred_entry: NONE,
      sent_headers: HEADERS([P('Referer'), P(location.origin + '/')]),
      subtitles: NONE,
      // title / thumbnail_url 在真实样本里是 some(...)，属可选字段。
      // 用 none 也能过（zod 可选接受 null），但跟随真实格式更稳妥。
      thumbnail_url: _thumb ? SOME(U(_thumb)) : NONE,
      title: SOME(P(document.title || location.hostname)),
      type: P('m3u8_playlist'),
    };

    reported.set(url, media.hash.__serde_val);
    try {
      await chrome.runtime.sendMessage({ msg: { name: 'on_media', data: { tab_id: NONE, media } }, channel: CHANNEL_CONTENT_TO_SERVICE });
    } catch (e) { /* SW 未就绪时忽略，下次资源事件会重试 */ }
  }

  /* ★ CF_PAGE_META（2026-10-11，借鉴 ext-ytt）：页面侧取「离 video 最近的标题 + <video poster>」，
     由 SW 用 chrome.tabs.sendMessage 按需询问 —— 竞品 background.js 就是 `tabs.sendMessage(tab.id,{type})`，
     content.js 用 onMessage 应答。**不要**用 chrome.scripting.executeScript：实测在 SW 嗅探热路径上注入
     脚本会让列表页 2 个视频只入库 1 条、回归 7/8→5/8（见 AGENTS.md 那条 ⛔）。 */
  function __cfNearestHeading(el) {
    try {
      let n = el;
      for (let i = 0; i < 6 && n; i++) {
        n = n.parentElement;
        if (!n) break;
        const h = n.querySelector('h1,h2,h3,[role="heading"]');
        if (h && h.textContent && h.textContent.trim().length > 2) return h.textContent.replace(/\s+/g, ' ').trim();
      }
    } catch (e) {}
    return '';
  }
  function __cfPickTitle() {
    try {
      const v = document.querySelector('video');
      if (v) { const near = __cfNearestHeading(v); if (near) return near; }
      const h1 = document.querySelector('h1');
      if (h1 && h1.textContent && h1.textContent.trim().length > 2) return h1.textContent.replace(/\s+/g, ' ').trim();
      const og = document.querySelector('meta[property="og:title"],meta[name="twitter:title"]');
      const ogT = og && og.getAttribute('content');
      if (ogT && ogT.trim().length > 2) return ogT.trim();
    } catch (e) {}
    return document.title || location.hostname;
  }
  function __cfPickThumb() {
    try {
      const toAbsolute = (value) => { try { if (!String(value || '').trim()) return ''; const u = new URL(String(value), location.href); return /^https?:$/.test(u.protocol) ? u.href : ''; } catch (e) { return ''; } };
      const v = document.querySelector('video');
      const p = v && toAbsolute(v.getAttribute('poster'));
      if (p) return p;
      for (const node of document.querySelectorAll('[poster]')) { const poster = toAbsolute(node.getAttribute('poster')); if (poster) return poster; }
      const og = document.querySelector('meta[property="og:image"],meta[name="twitter:image"]');
      const ogI = og && og.getAttribute('content');
      if (ogI) return ogI;
    } catch (e) {}
    return '';
  }
  try {
    chrome.runtime.onMessage.addListener((msg, _s, respond) => {
      if (!msg || msg.type !== 'CF_PAGE_META') return;
      /* ★ 只由主框架应答：本脚本是 <all_urls>，iframe（实测有广告 iframe）里的实例会抢先回答，
         导致标题变成 "aax-fe.amazon-adsystem.com" 这种广告域。 */
      try { if (window.top !== window) return; } catch (e) { return; }
      // Only attach dimensions to the exact requested rendition, never to another preload.
      try {
        const key = value => { const u = new URL(String(value || ''), location.href); return u.origin + u.pathname; };
        const requested = msg.mediaUrl && key(msg.mediaUrl);
        const video = requested && [...document.querySelectorAll('video')].find(v => v.currentSrc && key(v.currentSrc) === requested);
        if (video) {
          const single = document.querySelectorAll('video').length === 1;
          let thumb = '';
          const rule = globalThis.CF_RULES?.ruleFor(location.href);
          const tokenRe = rule?.params?.pageMeta?.mediaTokenRe;
          const token = tokenRe && new RegExp(tokenRe, 'i').exec(new URL(video.currentSrc).pathname)?.[1];
          if (token) {
            const image = [...document.querySelectorAll('img')].find(img => String(img.currentSrc || img.src || '').includes(token));
            if (image) thumb = image.currentSrc || image.src || '';
          }
          if (!thumb && video.getAttribute('poster')) {
            const poster = new URL(video.getAttribute('poster'), location.href);
            if (/^https?:$/.test(poster.protocol)) thumb = poster.href;
          }
          respond({ ok: true, title: single ? __cfPickTitle() : '', thumb: thumb || (single ? __cfPickThumb() : ''), mediaUrl: requested,
            width: Number(video.videoWidth) || 0, height: Number(video.videoHeight) || 0,
            duration: single && Number.isFinite(video.duration) ? video.duration : 0 });
          return true;
        }
      } catch (e) {}
      /* ★ 只在**单视频页**应答（2026-10-11 实测）：列表页/feed 页有多个 <video>，
         若给每个条目都填同一个页面级标题，面板会按标题去重 → 合并成 1 行，
         破坏「每个视频各占一行」（verify-stableid-local n=2/n=3/n=5 全失败）。 */
      let _vn = 0, _pn = 0; try { _vn = document.querySelectorAll('video').length; _pn = document.querySelectorAll('[poster]').length; } catch (e) {}
      if (_vn !== 1 && !(_vn === 0 && _pn === 1)) { respond({ ok: true, title: '', thumb: '' }); return true; }
      try { respond({ ok: true, title: __cfPickTitle(), thumb: __cfPickThumb() }); } catch (e) { respond({ ok: false }); }
      return true;
    });
  } catch (e) {}
  function estimateDuration(text) {
    const m = /#EXTINF:([\d.]+)/.exec(text);
    return m ? parseFloat(m[1]) : 0;
  }

  // ---- 资源监听：播放器一定会请求 m3u8/mpd ----
  const M3U8 = /\.m3u8(\?|$)/i;
  const MPD = /\.mpd(\?|$)/i;

  async function scan() {
    // 通道1：performance 资源计时（覆盖 <video src> / hls.js 加载的清单）
    const entries = performance.getEntriesByType('resource');
    for (const e of entries) {
      if (M3U8.test(e.name)) await handleM3u8(e.name);
      else if (MPD.test(e.name)) await handleMpd(e.name);
    }
    // 通道2：直接读 <video>/<source> 的 src —— 部分站点只在属性里给清单，
    //       performance 未必留下 resource entry
    try {
      for (const el of document.querySelectorAll('video[src], video source[src]')) {
        const u = abs(el.getAttribute('src'));
        if (!u) continue;
        if (M3U8.test(u)) await handleM3u8(u);
        else if (MPD.test(u)) await handleMpd(u);
      }
    } catch {}
  }

  async function handleMpd(url) {
    if (seen.has(url)) return;
    seen.add(url);
    const media = {
      cache: P('default'),
      discovery_timestamp_ms: P(Date.now()),
      duration: P(0),
      filename: NONE,
      has_drm: P(false),
      hash: P(`media_hash_${hashOf(url)}`),
      initiator: SOME(U(location.href)),
      is_youtube: P(false),
      master_url: U(url),
      // playlist 传空数组：实测（test-dash-path.mjs）确认扩展会自己解析 master_url。
      // 用 on-demand DASH 清单实测时，扩展成功解析并发起请求，
      // 报错为 "Expected larger size, but only got 217 bytes" —— 说明它在按
      // 「分段式 DASH」预期取数据，遇到单文件 BaseURL 才失败。
      // 结论：空 playlist 即可，解析由扩展负责；不要自己填。
      playlist: ARR([]),
      preferred_entry: NONE,
      sent_headers: HEADERS([P('Referer'), P(location.origin + '/')]),
      subtitles: NONE,
      thumbnail_url: NONE,
      title: SOME(P(document.title || location.hostname)),
      type: P('mpd_playlist'),
    };
    try {
      await chrome.runtime.sendMessage({ msg: { name: 'on_media', data: { tab_id: NONE, media } }, channel: 1 });
    } catch {}
  }

  // 首轮 + 持续轮询（播放器可能是 SPA 延迟创建的）
  scan();
  const timer = setInterval(scan, 1500);
  // 页面隐藏时降低频率，避免后台标签页耗电
  document.addEventListener('visibilitychange', () => {
    clearInterval(timer);
    if (!document.hidden) setInterval(scan, 1500);
  });
  window.addEventListener('pagehide', () => clearInterval(timer), { once: true });

  /* ======================================================================
   * 补充通道：fetch / XHR hook
   * ----------------------------------------------------------------------
   * 为什么要加：实测（verify-fetch-hook.mjs）表明 performance 只能看到
   * 「资源加载」类请求；站点通过 fetch/XHR 发起的取流与 API 请求不在其中。
   *   - TED：performance 能看到 m3u8，但 fetch 额外抓到了
   *     /api/graphite/talks-to-playlists 与 gql.ted.com/graphql 等接口
   *   - 某些站点用 fetch 拿 m3u8，performance 可能抓不到
   * 因此这里补一层 hook，让这两类请求也能进入发现流程。
   *
   * 注意：不改变原 fetch/XHR 行为，只旁路记录 URL 并主动触发一次处理。
   * ==================================================================== */
  const INTERESTING = /\.(m3u8|mpd)(\?|$)|usher\.|chunked|\/master\.|\/playlist\.|dashmanifest/i;
  const hooked = { fetch: false, xhr: false };

  function reportUrl(u) {
    if (!u || seen.has(u)) return;
    const s = String(u);
    if (/\.m3u8(\?|$)/i.test(s)) handleM3u8(abs(s) || s);
    else if (/\.mpd(\?|$)/i.test(s)) handleMpd(abs(s) || s);
  }

  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function' && !origFetch.__cfHooked) {
      const wrapped = function (...args) {
        try {
          const u = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
          if (INTERESTING.test(u)) { try { reportUrl(u); } catch {} }
        } catch {}
        return origFetch.apply(this, args);
      };
      wrapped.__cfHooked = true;
      window.fetch = wrapped;
      hooked.fetch = true;
    }
  } catch {}

  try {
    const origOpen = XMLHttpRequest.prototype.open;
    if (!origOpen.__cfHooked) {
      const wrapped = function (method, url, ...rest) {
        try { if (INTERESTING.test(url)) { try { reportUrl(url); } catch {} } } catch {}
        return origOpen.call(this, method, url, ...rest);
      };
      wrapped.__cfHooked = true;
      XMLHttpRequest.prototype.open = wrapped;
      hooked.xhr = true;
    }
  } catch {}

  if (hooked.fetch || hooked.xhr) {
    console.debug('[ClipForge] 媒体发现通道: performance + fetch(' + hooked.fetch + ') + xhr(' + hooked.xhr + ')');
  }
})();
