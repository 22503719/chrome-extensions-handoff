/* ============================================================================
   ClipForge Studio — Service Worker（自研重写 v2）
   ----------------------------------------------------------------------------
   职责边界（刻意收窄，降低风险）：
     ✅ 下载编排：UI → worker 派发、进度/结果/错误中继、落盘
     ✅ 状态管理：global_session_state 的 downloading / downloaded / notifications
     ✅ 与 worker 的握手与心跳
     ❌ 不做媒体嗅探发现（暂由 panel.js 负责，后续再换）
     ❌ 不做站点解析（injected 脚本负责）

   接口契约见 E:/2/_vdh-ref/rewrite-contract.md
     · BroadcastChannel("worker_service")，9 个频道号 0–8
     · 消息外壳 { channel, msg: { name, data } }
     · global_session_state 必须写 serde 包装格式

   写这份代码的原则：**按接口契约重新实现，不抄原实现**。
   凡是「为什么这么写」都有注释说明依据（多来自实测）。
   ============================================================================ */

/* ───────────────────────── 频道号（契约，不可改） ───────────────────────── */
import '../content/clipforge-license.js';

// Refunds survive panel closure and service worker restarts; successful downloads consume their ticket.
const REFUND_KEY = 'cf_pending_quota_refunds';
let refundChain = Promise.resolve();
let refundTimer = 0;
const refundMemory = new Set();
function scheduleRefundRetry() {
  if (!refundTimer) refundTimer = setTimeout(() => { refundTimer = 0; refundQuota(); }, 30000);
}
function refundQuota(ticket) {
  if (ticket) refundMemory.add(String(ticket));
  refundChain = refundChain.catch(() => {}).then(async () => {
    const stored = await chrome.storage.local.get(REFUND_KEY);
    const pending = stored[REFUND_KEY] || {};
    for (const key of refundMemory) pending[key] = true;
    await chrome.storage.local.set({ [REFUND_KEY]: pending });
    for (const key of Object.keys(pending)) {
      const result = await globalThis.CF_License.quotaRelease(key);
      if (result?.ok === true) { delete pending[key]; refundMemory.delete(key); }
    }
    await chrome.storage.local.set({ [REFUND_KEY]: pending });
    if (Object.keys(pending).length) scheduleRefundRetry();
    for (const [id, task] of Object.entries(state.downloading)) {
      if (task.status === 'failed' && task.quota_ticket && !pending[task.quota_ticket]) delete state.downloading[id];
    }
    saveState(true);
  }).catch(() => {
    scheduleRefundRetry();
    return false;
  });
  return refundChain;
}

const CH = {
  FROM_INJECTED: 0,
  FROM_CONTENT: 1,
  TO_WORKER: 2,
  FROM_WORKER: 3,
  FROM_UNTRUSTED: 4,
  TO_UNTRUSTED: 5,
  TO_CONTENT: 6,
  TO_INJECTED: 7,
  SELF: 8,
};
const BC_NAME = 'worker_service';
const STATE_KEY = 'global_session_state';

/* ───────────────────────── serde 编解码（契约核心） ─────────────────────────
   storage 里的对象不是普通 JSON，是带 __serde_tag 的包装。UI 与 injected 脚本
   都按这个格式读，所以解码必须完全兼容；编码只需产出 UI 认识的那几种。

   实测（v3-ui 的 unpack 对拍）需要的标签：
     primitive / url / some / none / object / array / map
   ─────────────────────────────────────────────────────────────────────────── */
const S = {
  /** 包装解码：{__serde_tag,__serde_val} → 普通 JS 值 */
  un(v) {
    if (v == null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(S.un);
    const tag = v.__serde_tag;
    if (!tag) {
      const o = {};
      for (const k of Object.keys(v)) o[k] = S.un(v[k]);
      return o;
    }
    const val = v.__serde_val;
    switch (tag) {
      case 'none': return null;
      case 'primitive':
      case 'url': return S.un(val);
      case 'some': return S.un(val);
      case 'object': {
        const o = {};
        for (const k of Object.keys(val || {})) o[k] = S.un(val[k]);
        return o;
      }
      case 'array': return (val || []).map(S.un);
      case 'map': {
        // map 的 __serde_val 是 [[k,v],...] 形式
        const m = {};
        for (const pair of val || []) {
          if (Array.isArray(pair) && pair.length >= 2) m[String(S.un(pair[0]))] = S.un(pair[1]);
        }
        return m;
      }
      default: return S.un(val);
    }
  },
  /** 编码成 serde 包装（只产出 UI 认的几种） */
  p(v) { return { __serde_tag: 'primitive', __serde_val: v }; },
  some(v) { return { __serde_tag: 'some', __serde_val: v }; },
  none() { return { __serde_tag: 'none' }; },
  url(v) { return { __serde_tag: 'url', __serde_val: v }; },
  obj(o) {
    const w = {};
    for (const k of Object.keys(o || {})) {
      const v = o[k];
      w[k] = (v === null || v === undefined) ? S.none() : S.p(v);
    }
    return { __serde_tag: 'object', __serde_val: w };
  },
  map(m) {
    return { __serde_tag: 'map', __serde_val: Object.entries(m || {}).map(([k, v]) => [S.p(k), v]) };
  },
};

/* ───────────────────────── 会话状态 ─────────────────────────
   六个子字段是契约要求（UI 会读）：
     discovered / downloading / downloaded / notifications / advertize_premium / tabs
   ─────────────────────────────────────────────────────────── */
const state = {
  discovered: {},
  downloading: {},
  downloaded: {},
  notifications: {},
  advertize_premium: { advertize: false, blocked: false, snooze: false },
  tabs: {},
};

/** 从 session storage 读回（SW 会被随时休眠，内存态不可信） */
async function loadState() {
  try {
    const raw = await chrome.storage.session.get(STATE_KEY);
    const v = raw && raw[STATE_KEY];
    if (!v) { stateLoaded = true; return; }
    const plain = S.un(v);
    /* ★ LOAD_MERGE（用户：「滚动后没保留之前的视频」）：原来这里把 discovered **整体覆盖**，
       而 loadState 在多处被调用（启动 / onStartup / 初始化链），并发或延迟的那次会把
       **刚滚动发现的新媒体**回退成旧快照 → 表现为"以前的视频没了"。
       改成合并：同 tab 的 media 取并集，同 hash 以**内存里的**为准（它更新）。 */
    if (plain && plain.discovered && typeof plain.discovered === 'object') {
      const cur = state.discovered || {};
      for (const [tid, b] of Object.entries(plain.discovered)) {
        const bb = b || {};
        if (!cur[tid]) { cur[tid] = bb; continue; }
        const cm = cur[tid].media || {};
        for (const [h, m] of Object.entries(bb.media || {})) {
          if (!cm[h]) cm[h] = m;                 /* 内存已有 → 保留内存（更新） */
        }
        cur[tid].media = cm;
        if (!cur[tid].meta && bb.meta) cur[tid].meta = bb.meta;
      }
      state.discovered = cur;
    }
    for (const k of ['downloading', 'downloaded', 'notifications', 'tabs']) {
      if (plain && plain[k] && typeof plain[k] === 'object') state[k] = plain[k];
    }
    if (plain && plain.advertize_premium) state.advertize_premium = plain.advertize_premium;
    stateLoaded = true;
    diag('stateLoad', '完成 discovered=' + Object.keys(state.discovered || {}).length + ' 桶');
    /* 回写：把 SW 启动后、加载完成前积累的内存改动（新入库媒体等）写回 storage */
    try { saveState(true); } catch (e) {}
  } catch (e) { stateLoaded = true; dbg('loadState 失败: ' + e); }
}

/* ───────────────────── Media 的 serde 编码（契约核心） ─────────────────────
   实测 dump 自旧 SW 的 discovered（见 _vdh-ref/discovered-sample.json）：
   **media 的每个字段都要单独包装**，不是整个对象包一层。字段 → 标签对照：

     cache / duration / extension / hash / type        → primitive
     discovery_timestamp_ms / supports_byte_ranges     → primitive
     has_drm / is_youtube                              → primitive
     filename / libav_demuxer / title                  → some(primitive) | none
     initiator / thumbnail_url                         → some(url) | none
     playlist                                          → array([object])
     sent_headers                                      → headers([...])
     preferred_entry                                   → none

   playlist 元素：{ av: object({audio:primitive, video:url}), demuxer: primitive,
                    quality: object({bitrate: some|none, audio_bitrate: some|none, size: some|none}), size?: primitive }

   最初我把 media 当普通对象直接塞进 map 里，结果 UI 的 unpack 解不出来
   —— 表现为「SW 确实嗅到了媒体，但面板显示 0 found」。
   ──────────────────────────────────────────────────────────────────────── */

function serdePlaylistEntry(e) {
  const av = {};
  av.audio = (e.av && e.av.audio) ? (typeof e.av.audio === 'string' ? S.url(e.av.audio) : e.av.audio) : S.none();
  av.video = (e.av && e.av.video) ? (typeof e.av.video === 'string' ? S.url(e.av.video) : e.av.video) : S.none();
  const o = {};
  /* HLS 变体才有 audio_language；实测标签是 none / some(primitive) */
  if (e.audio_language !== undefined) {
    o.audio_language = e.audio_language ? S.some(S.p(e.audio_language)) : S.none();
  }
  o.av = { __serde_tag: 'object', __serde_val: av };
  o.demuxer = S.p(e.demuxer || 'mp4');
  const q = {};
  q.bitrate = (e.quality && e.quality.bitrate != null) ? S.some(S.p(e.quality.bitrate)) : S.none();
  q.audio_bitrate = (e.quality && e.quality.audio_bitrate != null) ? S.some(S.p(e.quality.audio_bitrate)) : S.none();
  const sz = e.quality && e.quality.size;
  if (!sz) q.size = S.none();
  else if (typeof sz === 'object') {
    /* ★ HLS 的 size 是 {height,width} 对象，必须包成 some(object{...})；
       实测旧实现就是这样，包成 some(primitive) UI 会解不出来。 */
    q.size = S.some({ __serde_tag: 'object', __serde_val: { height: S.p(sz.height), width: S.p(sz.width) } });
  } else q.size = S.some(S.p(sz));
  o.quality = { __serde_tag: 'object', __serde_val: q };
  if (typeof e.size === 'number' && e.size > 0) o.size = S.p(e.size);
  return { __serde_tag: 'object', __serde_val: o };
}

/** 普通 Media 对象 → 契约要求的 serde 形式 */
function serdeMedia(m) {
  if (m && m.__serde_tag) return m;          // 注入脚本给的可能已经是包装好的，别重复包
  const o = {};
  o.cache = S.p(m.cache || 'default');
  o.discovery_timestamp_ms = S.p(m.discovery_timestamp_ms || Date.now());
  o.duration = S.p(m.duration === undefined || m.duration === null ? 'unknown' : m.duration);
  o.extension = S.p(m.extension || 'mp4');
  o.filename = m.filename ? S.some(S.p(m.filename)) : S.none();
  o.has_drm = S.p(!!m.has_drm);
  o.hash = S.p(m.hash || '');
  o.initiator = m.initiator ? S.some(S.url(m.initiator)) : S.none();
  /* ★ SITE_SCOPE：入库时的页面 host（面板据此只显示与当前页面同站的条目）。
     新字段必须在这里登记 —— serdeMedia 是**白名单式**，不登记就会被静默丢掉。 */
  o.site_host = m.site_host ? S.some(S.p(m.site_host)) : S.none();
  /* ★ origin：sniff（嗅探，导航即清）/ inject（注入或规则上报，导航后保留）/ rule（feed 持久化） */
  o.origin = m.origin ? S.some(S.p(m.origin)) : S.none();
  o.is_youtube = S.p(!!m.is_youtube);
  o.libav_demuxer = m.libav_demuxer ? S.some(S.p(m.libav_demuxer)) : S.none();
  o.playlist = { __serde_tag: 'array', __serde_val: (m.playlist || []).map(serdePlaylistEntry) };
  o.preferred_entry = S.none();
  o.sent_headers = { __serde_tag: 'headers', __serde_val: m.sent_headers || [] };
  o.supports_byte_ranges = S.p(!!m.supports_byte_ranges);
  o.thumbnail_url = m.thumbnail_url ? S.some(S.url(m.thumbnail_url)) : S.none();
  o.title = m.title ? S.some(S.p(m.title)) : S.none();
  o.type = S.p(m.type || 'http_playlist');
  /* HLS 专属字段（实测：http_playlist 没这两个，m3u8_playlist 才有）
       master_url → url 标签（不是 some(url)）
       subtitles  → none，或 some(array) */
  if (m.master_url) o.master_url = S.url(m.master_url);
  if (m.subtitles && m.subtitles.length) {
    o.subtitles = S.some({ __serde_tag: 'array', __serde_val: m.subtitles.map((x) => S.obj(x)) });
  } else if (m.type === 'm3u8_playlist') {
    o.subtitles = S.none();
  }
  return { __serde_tag: 'object', __serde_val: o };
}

/** discovered[tabId] = { media: Map<hash,Media>, meta: Option<Object> } */
function serdeTabHolder(holder) {
  const media = holder && holder.media ? holder.media : {};
  const entries = Object.entries(media).map(([h, m]) => [S.p(h), serdeMedia(m)]);
  const metaKeys = holder && holder.meta ? Object.keys(holder.meta) : [];
  const metaWrap = metaKeys.length
    ? S.some({ __serde_tag: 'object', __serde_val: (() => { const o = {}; for (const k of metaKeys) o[k] = S.p(holder.meta[k]); return o; })() })
    : S.none();
  return {
    __serde_tag: 'object',
    __serde_val: {
      media: { __serde_tag: 'map', __serde_val: entries },
      meta: metaWrap,
    },
  };
}

/* ───────────────────── 当前活动标签页 ─────────────────────
   UI 靠 current_win_tab 决定「显示哪个 tab 的媒体」。
   缺了它 → 媒体明明在 discovered 里，面板还是 0 found（实测踩到）。
   格式（dump 自旧 SW）：
     current_win_tab = object{ tab_id: some(primitive) | none, win_id: some(primitive) | none }
   ───────────────────────────────────────────────────────── */
const curTab = { tabId: null, winId: null };

async function refreshCurrentTab() {
  try {
    const [t] = await chrome.tabs.query({ lastFocusedWindow: true, active: true });
    if (t) { curTab.tabId = t.id; curTab.winId = t.windowId; saveState(true); }
  } catch (e) { /* 查询失败不影响其它功能 */ }
}
let tabTrackArmed = false;
function installTabTracking() {
  if (tabTrackArmed) { diag('tabTrack', '已装过，跳过重复注册'); return; }
  tabTrackArmed = true;
  diag('tabTrack', '注册（首次）');
  try {
    chrome.tabs.onActivated.addListener(async (info) => {
      try {
        const t = await chrome.tabs.get(info.tabId);
        curTab.tabId = t.id; curTab.winId = t.windowId; saveState(true);
      } catch (e) {}
    });
    chrome.windows.onFocusChanged.addListener(async (winId) => {
      if (winId === chrome.windows.WINDOW_ID_NONE) return;
      try {
        const [t] = await chrome.tabs.query({ windowId: winId, active: true });
        if (t) { curTab.tabId = t.id; curTab.winId = t.windowId; saveState(true); }
      } catch (e) {}
    });
    chrome.tabs.onRemoved.addListener((id) => {
      if (curTab.tabId === id) { curTab.tabId = null; delete state.discovered[String(id)]; saveState(true); }
    });
    dbg('已注册 标签页跟踪');
  } catch (e) { dbg('注册标签页跟踪失败: ' + e); }
}

/* ═══════════════════════ 下载任务队列 ═══════════════════════
   为什么必须有队列（旧实现 ru() 的第一行就是 queueTask，实测教训）：
     worker 把下载内容先写进 OPFS 再产出 blob URL。若两个下载同时跑，
     第二次 createSyncAccessHandle 会抛
       NoModificationAllowedError: there is another open Access Handle …
     —— 下载虽然能成，但日志里全是假报错，面板上也会闪错误。
   契约：并发上限 = 设置里的 max_concurrent_downloads（旧实现默认 6），
         YouTube 限 1（youtube_throttle）。
   ═══════════════════════════════════════════════════════════ */
const queue = { running: 0, max: 6, waiting: [], serial: Promise.resolve() };

function setQueueMax(n) { queue.max = Math.max(1, Number(n) || 1); pumpQueue(); }
function pumpQueue() {
  while (queue.waiting.length && queue.running < queue.max) queue.waiting.shift()();
}
/* 调试钩子：测试脚本用它判断队列是否排空、必要时强制清空。
   为什么需要：测试对单个站点只等几十秒就会放弃换下一个，
   而 SW 里的任务还在等 worker 回报 —— 槽位不释放的话后续下载会全部排队卡死
   （实测 queued running=6 waiting=1，表现为「点了没反应」）。 */
globalThis.__cfQueueStats = () => ({ running: queue.running, waiting: queue.waiting.length, max: queue.max });
globalThis.__cfQueueReset = () => {
  const n = queue.running;
  queue.running = 0; queue.waiting.length = 0; inflight.clear();
  diag('queueReset', 'cleared running=' + n);
  return n;
};

function queueTask(fn, opts = {}) {
  return new Promise((resolve, reject) => {
    const run = async () => {
      queue.running++;
      try { resolve(await fn()); }
      catch (e) { reject(e); }
      finally { queue.running = Math.max(0, queue.running - 1); pumpQueue(); }   // 限幅：测试强制清空后可能变负
    };
    /* serial（YouTube 限 1 路）：**不能改全局 max** ——
       最初写成 `if (opts.serial) queue.max = 1`，结果 YouTube 跑过一次后
       全局上限永远是 1，后续所有下载互相排队（实测踩到）。
       改成挂在一条独立的串行链上，不影响别的任务。 */
    if (opts.serial) {
      queue.serial = queue.serial.then(() => new Promise((res) => { run().finally(res); })).catch(() => {});
      return;
    }
    if (queue.running < queue.max) run();
    else { queue.waiting.push(run); diag('queued', 'running=' + queue.running + ' waiting=' + queue.waiting.length); }
  });
}

/* 等在途下载的 worker 回报：download_id → { resolve, reject } */
const inflight = new Map();

/** 派发给 worker 并等它回报结果 */
function dispatchAndWait(id, toSend, media, meta) {
  return new Promise((resolve, reject) => {
    /* dispatchAndWaitRetry：worker 首次就绪慢时，先发的 download 消息会被丢掉
       （实测整轮里前几次下载稳定超时、后面反而正常）。
       做法：发完 6 秒还没收到任何回报就重发，最多 3 次。
       重发是安全的：worker 按 download_id 处理，同一个 id 重复投递不会重复下载
       （它的进度/结果消息都带同一个 id，先到的那条就 resolve 了）。 */
    const timer = setTimeout(() => {
      if (inflight.has(id)) { inflight.delete(id); reject(new Error('worker_timeout')); }
    }, 6 * 60 * 60 * 1000);                            // 6 小时兜底（大文件）
    /* ★ 不做重发！
       我一度加过「6 秒无回报就重发（最多 3 次）」，本意是兜住「首个下载消息丢失」。
       但那个问题的真因是**监听器重复注册**（ensureRuntimeListener 在 activate 里
       又挂了一次，已修）。重发留下来只剩害处：
       同一个 download_id 被投递多次 → worker 对同一 id 开了多次下载
       → 两次都写 download_<id>.mp4 → createSyncAccessHandle 冲突
       → 卡死（ted 实测：doDownloadOk 后 6s 重发、随即 NoModificationAllowedError、永不返回）。 */
    inflight.set(id, {
      resolve: (r) => { clearTimeout(timer); resolve(r); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    toWorker('download', { download_args: toSend, media: media || {}, meta: meta || {} });
  });
}

/** 写回（防抖：进度可能每秒来几次，不必每次都落盘） */
let saveTimer = 0;
let stateLoaded = false;   /* ★ loadState 是否完成（未完成禁止写入，见下） */
function saveState(now) {
  /* ★ STATE_LOADED_GATE（实测根因）：SW 被导航唤醒重启后内存 state 从空开始，
     loadState() 是异步的 —— 若嗅探在它完成前就入库并触发 saveState，
     会把**空的 discovered 写回 session storage 覆盖存量** →
     用户现象「切到下一个视频后 m0，旧行全没」。未完成加载一律跳过写入
     （内存里积累的条目等 loadState 完成后由它自己回写）。 */
  if (!stateLoaded) { diag('stateGate', 'loadState 未完成 → 跳过写入'); return; }
  if (saveTimer && !now) return;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
  /* ★ 整个 state 对象本身也必须 serde 包装！
     UI 的读法是 `st.global_session_state.__serde_val || {}` —— 直接取 __serde_val。
     我最初写的是裸对象 {discovered:…, downloading:…}，没有 __serde_val，
     于是 UI 拿到 {} → 媒体明明在库里也显示 0 found（实测卡了很久才发现）。
     旧 SW 的顶层确实是 {__serde_tag:'object', __serde_val:{…}}。 */
  const payload = {
    __serde_tag: 'object',
    __serde_val: {
    /* ★ discovered 必须是 Map<tabId, object{media: Map<hash,Media>, meta: Option<Object>}>，
       而且 **media 的每个字段都要单独 serde 包装**（见上面 serdeMedia 的注释）。
       早先这里写成 S.map(state.discovered)，只包了外层 map、没包 media 字段
       → SW 确实嗅到了媒体，但面板显示 0 found（UI 的 unpack 解不出来）。 */
    discovered: {
      __serde_tag: 'map',
      __serde_val: Object.entries(state.discovered || {}).map(([tabId, holder]) => [
        S.p(Number(tabId) || tabId),
        serdeTabHolder(holder),
      ]),
    },
    downloading: S.map(state.downloading),
    downloaded: S.map(state.downloaded),
    notifications: S.map(state.notifications),
    /* ★ 实测旧 SW 的 advertize_premium 只有两个字段（严格 schema，多写会被拒） */
    advertize_premium: S.obj({ advertize: true, blocked: false }),
    tabs: S.obj(state.tabs),
    /* ★ 这三个键最初漏了。缺 current_win_tab → 面板找不到当前标签页 → 0 found */
    current_win_tab: {
      __serde_tag: 'object',
      __serde_val: {
        tab_id: curTab.tabId != null ? S.some(S.p(curTab.tabId)) : S.none(),
        win_id: curTab.winId != null ? S.some(S.p(curTab.winId)) : S.none(),
      },
    },
    suspecting_saveas: S.p(false),
    transient_history: { __serde_tag: 'array', __serde_val: [] },
    },
  };
  /* ★ SAVE_LOG（2026-10-11）：记录每次 saveState 写入的 discovered 概况（环形 24 条）到 storage.session，
     用来定位「内存里清理/新增都对，但 storage 副本仍旧」到底是**哪一次写入**把旧数据写回的。
     借鉴 ext-ytt（background.js 把 SNIFF 状态与 storage 同步双写/双删、并可观测）的思路：
     先把"谁在什么时候写了什么"变成可读事实，再改逻辑，不再靠猜。 */
  try {
    const _per = Object.entries(state.discovered || {}).map(([tid, h]) => ({
      t: String(tid), n: (h && h.media) ? Object.keys(h.media).length : 0,
      o: (h && h.media) ? Object.keys(h.media).map((k) => {
        const w = h.media[k];
        const o = (w && w.__serde_tag === 'object' && w.__serde_val) ? (S.un(w) || {}) : (w || {});
        return String((o && o.origin) || '?');
      }) : [],
    }));
    globalThis.__cfSaveLog = (globalThis.__cfSaveLog || []);
    globalThis.__cfSaveLog.push({ at: Date.now(), now: !!now, per: _per });
    if (globalThis.__cfSaveLog.length > 24) globalThis.__cfSaveLog.shift();
    chrome.storage.session.set({ cf_save_log: globalThis.__cfSaveLog }).catch(() => {});
  } catch (e) {}
  chrome.storage.session.set({ [STATE_KEY]: payload }).catch((e) => dbg('saveState 失败: ' + e));
}
function saveStateSoon(now) {
  /* ★ NAV_FAST_SAVE：新媒体入库时传 now=true 立即落盘 ——
     实测「入库 → 面板上屏」里有 400ms 就是这段防抖（用户：「换了视频读取显示很慢」）。 */
  if (now) {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    saveState(true);
    return;
  }
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = 0; saveState(true); }, 400);
}

/* ───────────────────────── 日志 ───────────────────────── */
const DEBUG = true;
function dbg(...a) { if (DEBUG) { try { console.log('[CF-SW]', ...a); } catch (e) {} } }

/* ───────────────────────── 通道 ─────────────────────────
   ★ 重要：两种传输方式，不能混
     · channel 0/1（injected 上报 / UI 指令）→ chrome.runtime.onMessage
       因为发送方是内容脚本，用的是 chrome.runtime.sendMessage
     · channel 2/3（与 worker）→ BroadcastChannel("worker_service")
       因为 worker 跑在另一个页面里，没有 runtime 通道
   最初只写了 BroadcastChannel，结果 UI 指令和媒体上报全收不到（实测识别 0 个）。
   ─────────────────────────────────────────────────────────── */
let bc = null;
function ensureBC() {
  if (bc) return bc;
  try { bc = new BroadcastChannel(BC_NAME); } catch (e) { dbg('BroadcastChannel 不可用: ' + e); return null; }
  bc.addEventListener('message', (ev) => {
    try { onMessage(ev.data, null); } catch (e) { dbg('onMessage 异常: ' + e); }
  });
  return bc;
}
function send(channel, name, data) {
  const b = ensureBC();
  if (!b) return;
  try { b.postMessage({ channel, msg: { name, data } }); } catch (e) { dbg('send 失败 ' + name + ': ' + e); }
}
const toWorker = (name, data) => send(CH.TO_WORKER, name, data);
const toContent = (name, data) => send(CH.TO_CONTENT, name, data);

/** 内容脚本侧（channel 0/1）从 runtime 消息进来。★ 幂等：只能挂一次 */
let runtimeListenerArmed = false;
function ensureRuntimeListener() {
  if (runtimeListenerArmed) { diag('rtListener', '已挂过，跳过重复注册'); return; }
  runtimeListenerArmed = true;
  diag('rtListener', '注册（首次）');
  chrome.runtime.onMessage.addListener((m, sender, sendResponse) => {
    try {
      if (!m || typeof m.channel !== 'number') return false;
      // channel 0/1 才走这条；2/3 是 BroadcastChannel 的活
      if (m.channel !== CH.FROM_INJECTED && m.channel !== CH.FROM_CONTENT) return false;
      onMessage(m, sender, sendResponse);
    } catch (e) { dbg('runtime.onMessage 异常: ' + e); }
    /* ASYNC_REPLY_DO_DOWNLOAD：只有 do_download 需要保留异步回包通道。
       startDownload 在 Worker 就绪并派发下载消息后回传 download_id；
       其余消息仍保持原来的不同步回包行为。 */
    try {
      const _n = m && m.msg && m.msg.name;
      if (_n === 'do_download') return true;
    } catch (e) {}
    return false;   // 不同步回包
  });
}

/* ───────────────────────── worker 宿主页管理 ─────────────────────────
   worker 必须跑在一个**扩展页面**里（它要 new Worker + OPFS）。
   原先注释说"放 offscreen 会抛 Li is not defined" —— 2026-10-08 复验**已不复现**：
   createDocument 成功、无报错、窗口清单不变（probe-offscreen.mjs）。
   ─────────────────────────────────────────────────────────────────── */
const HOST_URL = 'content/worker-host.html';

/* ★ HOST_OFFSCREEN（2026-10-08 修，用户报「点下载要出现新窗口」）：
   宿主页原先开在**独立 popup 窗口**（windows.create + state:'minimized'），
   实测 Chrome 在创建时**忽略 state:'minimized'** → 桌面上真的多出一个空白窗口：
     probe-host-window 实测：窗口数 1 → 2，宿主页所在窗口 type=popup、state=normal
   那正是用户截图里那个空白「ClipForge download host」。
   （更早的版本用后台标签页，用户嫌"标签栏多出插件页"；两个可见方案都被否过。）

   现在改为 **offscreen 文档优先** —— 真正不可见：不产生窗口、不占标签栏、不进任务栏。
   兜底顺序：offscreen → 后台标签页（active:false，且**不新建窗口**）。 */

/** offscreen 宿主是否存在。★ 不能拿 windows.getAll 扫 —— offscreen 文档不在窗口列表里
    （旧注释担心的"反复判定没有宿主页"就是这个原因，用 getContexts/hasDocument 即可解决） */
async function hasOffscreenHost() {
  try {
    if (chrome.runtime.getContexts) {
      const cs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (cs && cs.length) return true;
    }
    if (chrome.offscreen && chrome.offscreen.hasDocument) return await chrome.offscreen.hasDocument();
  } catch (e) {}
  return false;
}

async function openHostTab() {
  /* ① offscreen：不可见（首选） */
  try {
    if (chrome.offscreen && chrome.offscreen.createDocument) {
      if (!(await hasOffscreenHost())) {
        await chrome.offscreen.createDocument({
          url: HOST_URL,
          reasons: ['WORKERS'],
          justification: 'Host the download worker without showing any window or tab.',
        });
      }
      diag('host', 'created-offscreen');
      dbg('worker 宿主页已开在 offscreen（无窗口）');
      return { offscreen: true };
    }
  } catch (e) { diag('hostOffscreenFail', String((e && e.message) || e).slice(0, 120)); }
  /* ② 兜底：后台标签页（不新建窗口） */
  const url = chrome.runtime.getURL('/content/worker-host.html');
  const t = await chrome.tabs.create({ url, active: false });
  diag('host', 'created-tab');
  dbg('已创建 worker 宿主页（后台标签页）');
  return t;
}
let workerReadyAt = 0;
let hostTabId = null;

/** 诊断落盘：SW 的 console 在 Playwright 里抓不到，所以关键节点写 storage.local。
    这是唯一可靠的排障手段（旧实现也是这么干的，见 cf_fv_diag）。
    ★ 用「内存缓冲 + 防抖落盘」，不要每次 get→set。
      最初写成回调式读-改-写，多个 diag() 并发时会互相覆盖，
      结果是读出来经常是空（实测踩到，白排查了一轮）。 */
const diagBuf = {};
/* diagLog：**追加式事件时间线**。
   为什么需要：原来的「每键覆盖」诊断只能看到最后一次状态，
   排查「前几次下载失败、后面正常」这种时序问题时完全看不出发生了什么（实测踩到）。
   现在每次 diag 都往日志里追加一条，最多留 300 条。 */
const diagLog = [];
let diagTimer = 0;
function diag(k, v) {
  try {
    const val = (v === undefined ? null : v);
    diagBuf[k] = { v: val, at: Date.now() };
    diagLog.push({ t: Date.now(), k: k, v: String(val).slice(0, 160) });
    if (diagLog.length > 300) diagLog.shift();
    if (diagTimer) return;
    diagTimer = setTimeout(async () => {
      diagTimer = 0;
      try { await chrome.storage.local.set({ cf_sw_diag: diagBuf, cf_sw_log: diagLog }); } catch (e) {}
    }, 250);
  } catch (e) {}
}

async function ensureWorkerHost() {
  // 已有宿主页且最近有应答 → 直接用
  if (workerReadyAt && Date.now() - workerReadyAt < 60000) { diag('host', 'reuse-ready'); return true; }
  try {
    /* offscreen 宿主不在窗口列表里，必须先单独判一次 */
    if (await hasOffscreenHost()) { diag('host', 'found-offscreen'); return true; }
    /* ★ 用 windows.getAll({populate:true}) 而不是 tabs.query({url})：
       tabs.query 的 url 过滤对扩展页匹配不稳（实测漏判），
       旧实现也是遍历窗口里的 tab url 来判断的。 */
    const ws = await chrome.windows.getAll({ populate: true });
    const has = ws.some((w) => (w.tabs || []).some((t) => String((t && t.url) || '').includes('worker-host.html')));
    if (has) { diag('host', 'found-existing'); return true; }
  } catch (e) { diag('hostScanFail', String((e && e.message) || e)); }
  try {
    /* HOST_OFFSCREEN：宿主页开在 offscreen 文档里（见 openHostTab 的注释）。
       标签页与浮动窗口都被用户否过：前者"标签栏多出插件页"，后者"桌面多出空白窗口"。 */
    await openHostTab();
    return true;
  } catch (e) {
    diag('hostCreateFail', String((e && e.message) || e));
    dbg('创建 worker 宿主页失败: ' + e);
    return false;
  }
}

/** RELOAD_STALE_HOST 的配套：把已存在的宿主页标签重载一次，
    相当于重启里面的 worker，返回是否找到并重载成功。 */
async function reloadWorkerHost() {
  try {
    /* offscreen 宿主重载 = 关掉再建（offscreen 文档不在窗口列表里，找不到 tab 可 reload） */
    if (await hasOffscreenHost()) {
      try { if (chrome.offscreen && chrome.offscreen.closeDocument) await chrome.offscreen.closeDocument(); } catch (e) {}
      await openHostTab();
      diag('host', 'reloaded-offscreen');
      return true;
    }
    const ws = await chrome.windows.getAll({ populate: true });
    for (const w of ws) {
      for (const t of (w.tabs || [])) {
        if (String((t && t.url) || '').includes('worker-host.html') && t.id != null) {
          await chrome.tabs.reload(t.id);
          return true;
        }
      }
    }
    /* 没有宿主页 → 新建（offscreen 优先，不开窗口） */
    await openHostTab();
    return true;
  } catch (e) { diag('hostReloadFail', String((e && e.message) || e)); return false; }
}

/** 握手：等 worker 回报 is_ready_success（宿主页也会主动补发，双向兜底） */
function waitWorkerReady(timeoutMs = 10000) {
  return new Promise((resolve) => {
    if (workerReadyAt && Date.now() - workerReadyAt < 60000) return resolve(true);
    let done = false;
    const finish = (ok) => { if (!done) { done = true; clearInterval(iv); clearTimeout(to); resolve(ok); } };
    const iv = setInterval(() => toWorker('is_ready', null), 500);
    const to = setTimeout(() => finish(false), timeoutMs);
    pendingReady.push(() => finish(true));
    toWorker('is_ready', null);
  });
}
const pendingReady = [];

/* ───────────────────────── 下载编排 ─────────────────────────
   流程：
     UI(ch1) do_download → 记 downloading → 确保宿主 → 握手 → toWorker('download')
     worker(ch3) download_progress → 更新 downloading → saveStateSoon
     worker(ch3) download_result   → chrome.downloads.download(blob) → 写 downloaded
     worker(ch3) download_error    → 写 notifications(download_error) → 清 downloading
   ─────────────────────────────────────────────────────────── */
const LEGACY_KEYS = ['headers', 'good_basename', 'subdir', 'muxer', 'duration', 'save_as',
  'strategy', 'url', 'url_audio', 'will_use_jsfetch', 'content_length', 'audio_content_length',
  'is_youtube', 'throttle', 'download_id', 'extension', 'media_id'];

/** 往「发给 worker 的原始 serde 对象」里写一个字段。
    ★ 为什么需要：plainArgs() 解出来的是**副本**，我改副本（比如重算 will_use_jsfetch）
      根本传不到 worker —— 发出去的是 toSend（原始 serde 对象）。
      最初只改了副本，导致「重算 will_use_jsfetch」完全没生效（ted 实测卡死）。 */
function setSerdeField(toSend, key, value) {
  try {
    if (toSend && toSend.__serde_tag === 'object' && toSend.__serde_val && typeof toSend.__serde_val === 'object') {
      toSend.__serde_val[key] = S.p(value);
    } else if (toSend) {
      toSend[key] = S.p(value);
    }
  } catch (e) { dbg('setSerdeField(' + key + ') 失败: ' + e); }
}

/** 把 UI 发来的 download_args 解包成普通对象。
    实测两种形态都可能出现，必须都兼容：
      ① 整体包装：{__serde_tag:'object', __serde_val:{strategy, url, …}}
      ② 逐字段包装：{strategy:{__serde_tag:'primitive',…}, url:{…}, …}
    我最初只处理 ②，结果 args.strategy / args.url 全 undefined，
    下载条目全是空值卡在 queuing（实测）。 */
function plainArgs(a) {
  if (!a || typeof a !== 'object') return {};
  if (a.__serde_tag) {
    const p = S.un(a);
    return (p && typeof p === 'object') ? p : {};
  }
  const out = {};
  for (const k of Object.keys(a)) out[k] = S.un(a[k]);
  return out;
}

async function startDownload(args, media, meta, rawArgs, onAccepted) {
  const id = args.download_id || ('download_' + crypto.randomUUID());
  args.download_id = id;

  /* ★ 按 media hash 去重（契约要求，旧实现 Gy() 第一行就做这件事）：
       同一媒体若已在下载队列里，直接忽略新的派发。
       不去重的后果：两个下载同时写同一个 OPFS 输出文件 →
       worker 抛 NoModificationAllowedError: createSyncAccessHandle
       （实测：每次下载都报这个错，文件虽然出来了但日志脏且浪费带宽）。
       retry_download 会换一个新 hash，正是为了绕过这里的去重。 */
  /* ★ media.hash 实测会传空（面板给的 media 有时是 fallback 结构或 _raw 缺 hash），
     于是 media_hash 为空 → 面板 stateFor() 里
        act.find(x => x.hash && x.hash === m.hash)
     永远匹配不上 → 下载行不出现 → **没有进度条、没有速度、点完像没反应**。
     兜底：按标题在 discovered 里回查真实 hash（媒体列表里的 hash 是好的，
     实测为 media_hash_<16位数字>）。 */
  /* ★★ UNWRAP_MEDIA_FIRST —— 真正的病根。
     面板发来的 media 是 storage 里的**原始 serde 对象**，整体就是
       { __serde_tag:'object', __serde_val:{ hash:{…}, title:{…}, … } }
     所以直接读 media.hash 恒为 undefined（字段藏在 __serde_val 里），
     于是 media_hash 一直是空 → 面板 stateFor() 里
       act.find(x => x.hash && x.hash === m.hash)
     永远匹配不上 → **下载行不出现 → 没有进度条、没有速度、点完像没反应**。
     修法：先 S.un(media) 拿到普通对象再取字段；取不到再按标题回查 discovered。 */
  const M = (media && typeof media === 'object') ? S.un(media) : (media || null);
  const mTitle = String((M && (M.title || S.un(M.title))) || '');
  /* MERGE_ONE_ROW：**面板给的 media_hash 优先**。
     合并成一行后，同一行可能发出来自不同通路的档位（各自 _raw 里的 hash 不同）；
     面板统一下发「行 hash」作为权威值，只有以它为准，stateFor() 才能匹配上任务、
     进度才显示得出来（这正是上次合并失败的原因：media.hash 优先）。 */
  let mh = String(args.media_hash || (M && (M.hash || S.un(M.hash))) || '');
  if (!mh && mTitle) {
    for (const holder of Object.values(state.discovered || {})) {
      for (const h of Object.keys((holder && holder.media) || {})) {
        const cand = S.un((holder.media[h] || {})) || {};
        if (String(cand.title || '') === mTitle) { mh = String(h); break; }
      }
      if (mh) break;
    }
  }
  /* HASH_RESOLVE_TRACE：进度条不出现 = 面板按 hash 匹配不上任务。
     这里把三条 hash 来源都记下来 —— 尤其是**标题回查**那条：
     YouTube Shorts 的 Direct 1/2 与 Stream 2/2 标题完全相同，
     回查取「第一个标题匹配」可能返回另一条变体的 hash。 */
  {
    const _fromMedia = String((M && (M.hash || S.un(M.hash))) || "");
    const _fromArgs = String(args.media_hash || "");
    diag("hashResolve", "media=" + _fromMedia.slice(0, 24)
      + " args=" + _fromArgs.slice(0, 24)
      + " final=" + String(mh || "").slice(0, 24)
      + (mh && !_fromMedia && !_fromArgs ? " ←标题回查" : "")
      + " title=" + String(mTitle || "").slice(0, 28));
  }
  if (mh) {
    for (const d of Object.values(state.downloading)) {
      /* ★ DEDUPE_SKIP_INACTIVE：只有**真正还在跑**的任务才挡住重复派发。
         实测（用户报「暂停了就不能重新下载了」）：
           pause_download 只把状态置为 paused，不删任务记录，
           而这里原来只看 media_hash 相同就 return →
           暂停之后任何重新派发都被静默忽略（点按钮没反应、行永远停在「已暂停」）。
         暂停/取消/完成/失败/中断这些终态都该放行，让用户能重下或续下。 */
      const _INACTIVE = /^(paused|cancelled|canceled|aborted|done|complete|completed|error|failed|interrupted)$/i;
      if (d && d.media_hash && d.media_hash === mh && !_INACTIVE.test(String(d.status || ''))) {
        diag('dedupe', 'ignored same media ' + String(mh).slice(0, 26));
        dbg('同一媒体已在下载中，忽略重复派发: ' + mh);
        const existingId = String(d.download_id || id);
        if (args.quota_ticket && args.quota_ticket !== d.quota_ticket) refundQuota(args.quota_ticket);
        try { if (typeof onAccepted === 'function') onAccepted(existingId); } catch (e) {}
        return existingId;
      }
    }
  }
  dbg('开始下载 ' + id + ' strategy=' + args.strategy
    + ' url=' + String(args.url || '').slice(0, 60)
    + ' keys=' + Object.keys(args).length);

  state.downloading[id] = {
    status: 'queuing',
    percent: null,
    fetched_bytes_count: 0,
    output_duration_s: 0,
    strategy: args.strategy || '',
    url: args.url || '',
    /* ★ 必须 S.un() 解包！media.hash 是 serde 包装对象，
       直接存进去的话下面按 hash 去重的比较（对象 === 字符串）永远为 false
       → 去重形同虚设 → 同一媒体被派发两次 → 两个下载抢同一个 OPFS 文件
       → createSyncAccessHandle 冲突（实测就是这个错）。 */
    /* UNWRAP_MEDIA_FIRST：media 整体是 serde object 包装，
       必须先 S.un(media) 拿到真正的字段对象，再取 hash/title。 */
    media_hash: mh || args.media_hash || '',
    quota_ticket: String(args.quota_ticket || state.downloading[id]?.quota_ticket || ''),
    /* TOTAL_IN_ARGS：面板下发的这一档真实体积（视频+音轨）。
       面板用它算进度分母 —— 之前靠事后反查 media，遇到站点规则注入
       （任务 hash 是 site:vimeo）或媒体离开列表就拿不到，进度恒 0%。 */
    total_bytes: (Number(args.total_bytes) || 0),
    media: { hash: mh || '', title: mTitle },
    title: mTitle,
    /* 面板的标题兜底链是 S(media.title) || S(args.good_basename) || 'Download'，
       这里把 args 一并带上，标题缺失时才有兜底 */
    download_args: { good_basename: args.good_basename || '', extension: args.extension || '' },
    started_at: Date.now(),
  };
  saveState(true);

  const ok = await ensureWorkerHost();
  if (!ok) { finishError(id, { kind: 'no_worker_host' }); return id; }

  const tReady = Date.now();
  /* RELOAD_STALE_HOST：宿主页标签还在、但 worker 不回握手。
     原来只判「标签页在不在」，workerReadyAt 一超 60s 就当没就绪，
     于是每个下载白等 15 秒（慢组连续出现 ready TIMEOUT 15001ms）。
     现在超时就重载宿主页重启 worker 再等一次，只重试一次，
     免得反复重载把正在跑的任务打断。 */
  let ready = await waitWorkerReady(8000);
  if (!ready) {
    const reloaded = await reloadWorkerHost();
    diag('ready', 'TIMEOUT→重载宿主页 ' + (reloaded ? 'ok' : '失败'));
    if (reloaded) ready = await waitWorkerReady(8000);
  }
  diag('ready', (ready ? 'ok' : 'TIMEOUT') + ' ' + (Date.now() - tReady) + 'ms');
  if (!ready) dbg('worker 未在超时内就绪，仍尝试派发（宿主页会补发 is_ready）');

  /* ★ 发给 worker 的 download_args **必须是 serde 包装形式**！
     worker 入口第一行是 `let r = ee(e.data.download_args)` —— 它用自己的 ee() 解包。
     我最初发的是 plainArgs 之后的裸值，worker 解出来 strategy 是 undefined，
     落到策略分派的 else 分支，直接 `throw new Error("Unreachable")`（实测就是这条）。
     做法：把 UI 发来的**原始对象原样转发**，不要解包后再发。 */
  const toSend = rawArgs || null;
  if (!toSend) { dbg('没有原始 download_args，无法派发给 worker'); finishError(id, { kind: 'no_args' }); return id; }

  /* 旧实现 tu() 会重算 will_use_jsfetch：带了 GET 参数就用 jsfetch（保留参数）。
     ★ 必须写回 toSend（serde 形态），改 args 副本无效 —— 见 setSerdeField 注释。 */
  if (args.carry_get_params !== undefined) {
    const wj = !args.carry_get_params;
    args.will_use_jsfetch = wj;
    setSerdeField(toSend, 'will_use_jsfetch', wj);
    diag('wjs', 'carry_get_params=' + args.carry_get_params + ' → will_use_jsfetch=' + wj);
  }

  /* 把 download_id 写进**发给 worker 的原始参数**里。
     只改本地 args.download_id 而 rawArgs 里没有的话，worker 会取到别的 id，
     回报进度与错误时对不上号（实测）。两种包装形态都要写。 */
  try {
    if (toSend.__serde_tag === 'object' && toSend.__serde_val && typeof toSend.__serde_val === 'object') {
      toSend.__serde_val.download_id = S.p(id);
    } else {
      toSend.download_id = S.p(id);
    }
  } catch (e) { dbg('写入 download_id 失败: ' + e); }

  /* ★ 准备阶段：注册请求头注入规则（见 registerDnrRules 的注释）。
     缺了它，worker 取分片时没有 Referer/Cookie/Sec-* 等页面态请求头，
     校验严格的站点会 403 —— 表现是「能识别但下不动」。
     收尾时必须在队列任务的 finally 里撤掉，否则规则会一直挂在会话上。 */
  const injectPairs = dnrPairs(args.headers);
  const hrefOf = (x) => (typeof x === 'string' ? x : (x && x.href) ? x.href : '');
  const dnrUrls = [];
  for (const k of ['url', 'url_audio']) { const h = hrefOf(args[k]); if (h) dnrUrls.push(h); }
  let dnrIds = [];
  if (injectPairs.length && dnrUrls.length) {
    /* ② HLS 还要把分片 URL 也登记上（旧实现 Hm() 的核心动作） */
    const isHls = /^m3u8_/.test(String(args.strategy || ''));
    const allUrls = isHls ? await prepareHlsHeaders(args, dnrUrls, injectPairs) : dnrUrls;
    dnrIds = await registerDnrRules(allUrls, injectPairs);
    /* ★ 不做 headers 突变！
       我一度照旧实现 Zm()/Zs() 把「已注入的头」从 download_args.headers 里删掉，
       但那是**在不同数据形态上操作**：旧实现的 args.headers 是 Headers 对象，
       而 UI 发来的是 **serde 包装的数组** —— 我把它换成了裸数组，
       worker 的 ee() 解包直接失败 → 静默卡死（ted 实测：doDownloadOk 之后毫无回报）。
       DNR 的 operation:"set" 本来就会覆盖同名请求头，重复发送无害，所以不做这个删减。 */
    stripInjectedHeaders(args);   // 函数保留备用（用在对的形态上时才安全）
  } else if (!injectPairs.length) {
    diag('dnr', '无需注入（媒体没有 Referer/Cookie/Sec-* 等头）');
  }

  /* ★ 直接派发，**不经过队列**。
     我一度在这里挂 queueTask（本意是防 OPFS 冲突），实测反而更不稳：
     测试对单站点只等几十秒就换下一个，而 SW 里的任务还在等 worker 回报 →
     槽位不释放 → 后续下载全部排队 → 表现成「点了没反应」，
     整轮通过率从 7/7 掉到 3/7（实测）。去掉门控后恢复稳定。
     queueTask / __cfQueueReset 保留备用（面板批量下载会用到）。
     download_id 已写进 toSend，worker 会用同一个 id 回报。 */
  dispatchAndWait(id, toSend, media, meta)
    .then(async (res) => {
      await removeDnrRules(dnrIds);            // 无论成败都要撤规则
      diag('workerDone', id);
      if (state.downloading[id]?.status === 'paused') return;
      if (res && res.aborted_no_partial) {
        if (state.downloading[id]?.quota_ticket) state.downloading[id].status = 'failed';
        refundQuota(state.downloading[id]?.quota_ticket);
        if (!state.downloading[id]?.quota_ticket) delete state.downloading[id];
        saveState(true);
        return;
      }
      await saveBlob(id, res || {});
    })
    .catch(async (e) => {
      await removeDnrRules(dnrIds);
      finishError(id, { kind: 'worker_failed', reason: String((e && e.message) || e).slice(0, 200) });
    });
  try { if (typeof onAccepted === 'function') onAccepted(String(id)); } catch (e) {}

  return id;
}

function finishError(id, error) {
  const failedTask = state.downloading[id];
  if (failedTask?.quota_ticket) failedTask.status = 'failed';
  refundQuota(state.downloading[id]?.quota_ticket);
  const e = error || {};
  state.notifications['notification_' + crypto.randomUUID()] = {
    type: 'download_error',
    timestamp: Date.now(),
    /* ★ PREPARE_FAIL（2026-10-13）：必须带上 download_id ——
       面板侧唯一能**精确**把失败归到某一行的键（notifications 的 key 是随机 notification_uuid）。
       没有它，面板只能靠"时间戳比派发晚"猜，会误伤同行其它下载。 */
    download_id: String(id || ''),
    details: typeof e === 'string' ? e : JSON.stringify(e).slice(0, 300),
  };
  if (!failedTask?.quota_ticket) delete state.downloading[id];
  saveState(true);
  dbg('下载失败 ' + id + ' → ' + JSON.stringify(e).slice(0, 160));
}

/** 等浏览器真正把文件读完。
    ★ 为什么必须等：worker 产出的是 blob URL，指向 OPFS 里的数据。
      我最初 download() 之后**立刻** revoke 并标记完成 —— 浏览器还没读完就吊销了 URL，
      结果是**文件被截断**（实测 w3schools 期望 788,493 字节，只拿到 0.56 MB），
      并且 worker 那边报 NoModificationAllowedError: createSyncAccessHandle
      （它想清理 OPFS，但句柄还被下载占着）。
      旧实现也是先 `ew(c)` 等下载结束再收尾。
    做法：onChanged 监听 + 轮询兜底（SW 可能被挂起，单靠监听会漏事件）。 */
function waitDownloadDone(downloadId, timeoutMs = 180000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); clearInterval(poll); try { chrome.downloads.onChanged.removeListener(onCh); } catch (e) {} resolve(r); };
    const onCh = (d) => {
      if (!d || d.id !== downloadId) return;
      if (d.state && d.state.current === 'complete') finish({ ok: true, state: 'complete' });
      else if (d.state && d.state.current === 'interrupted') finish({ ok: false, state: 'interrupted', reason: d.error && d.error.current });
    };
    try { chrome.downloads.onChanged.addListener(onCh); } catch (e) {}
    const poll = setInterval(async () => {
      try {
        const [it] = await chrome.downloads.search({ id: downloadId });
        if (!it) return;
        if (it.state === 'complete') finish({ ok: true, state: 'complete', bytes: it.fileSize || it.bytesReceived });
        else if (it.state === 'interrupted') finish({ ok: false, state: 'interrupted', reason: it.error });
      } catch (e) {}
    }, 1200);
    const timer = setTimeout(() => finish({ ok: false, state: 'timeout' }), timeoutMs);
  });
}

/** 落盘：把 worker 产出的 blob URL 交给 chrome.downloads */
async function saveBlob(id, res) {
  const blobUrl = res.internal_bloburl;
  const internalName = res.internal_filename || '';
  if (!blobUrl) return finishError(id, { kind: 'no_blob' });

  /* FAIL_ON_BAD_ENDING：worker 如实报了失败就别再当成成功落盘。
     原来只看浏览器下载成功没有（fin.ok），worker 的 ending_reason 完全没用上 ——
     实测下载出 0 字节文件、ending_reason 是 other_failure，面板照样显示「完成」。
     契约：只有字符串 "end_of_file" 才算成功；user_abort / percentage_incomplete /
     other_failure 都要走失败路径，并把原因如实带给面板。 */
  const ending = res.ending_reason;
  const endingOk = ending === 'end_of_file';
  if (!endingOk) {
    const reason = typeof ending === 'string'
      ? ending
      : JSON.stringify(ending || { unknown: true }).slice(0, 200);
    diag('badEnding', 'internal=' + internalName + ' ending=' + reason);
    finishError(id, { kind: 'worker_' + (ending && ending.user_abort ? 'aborted' : 'failed'), reason });
    return null;
  }
  /* 诊断：OPFS 临时文件名。若两次下载撞名，第二次 createSyncAccessHandle 会失败
     （Access Handles cannot be created if there is another open Access Handle）。 */
  diag('save:' + id.slice(-6), 'internal=' + internalName + ' ending=' + JSON.stringify(res.ending_reason || null).slice(0, 60));

  /* FILENAME_FALLBACK_CHAIN：文件名兜底链。
     原来只有 task.title 一个来源，media 的 title 为空时就落成 "video.mp4"
     （实测慢组 vimeo2/kick/douyin 全是这个名字，用户看不出下的是什么）。
     面板其实已经把标题放在 download_args.good_basename 里发过来了，
     这里一直没取。 */
  const task = state.downloading[id] || {};
  const urlTail = (u) => {
    try {
      const p = new URL(String(u || '')).pathname.split('/').filter(Boolean).pop() || '';
      return decodeURIComponent(p).replace(/\.[a-z0-9]{2,5}$/i, '');
    } catch (e) { return ''; }
  };
  let base = String(
    (task.media && task.media.title) || task.title ||
    (task.download_args && task.download_args.good_basename) ||
    urlTail(task.url) || 'video'
  ).trim() || 'video';
  /* ★ 文件名必须清理 Windows 非法字符 < > : " / \ | ? * 与控制字符。
     实测：TED 标题 "Bill Gates: The next outbreak? ... | TED Talk" 含 : ? |，
     chrome.downloads.download 直接抛 Invalid filename，下载从未创建，
     而错误被吞掉 → 面板永久停在 "Finishing up 100%"。
     另外末尾的点/空格 Windows 也不接受，一并剥掉。 */
  base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim() || 'video';
  const ext = res.extension || 'mp4';

  /* ★ DL_DIR_PREF（用户要求：能自己设置下载目录）。实测本 fork 里 args 的 subdir/save_as

     从未被使用（SW 一直写死 filename=base.ext、saveAs:false）—— 这里真正接上：

     ① 子文件夹：相对浏览器下载目录（浏览器会自动创建），净化非法字符；

     ② saveAs：让系统「另存为」对话框决定目录（唯一能选任意绝对路径的方式）。 */

  let _dlPrefs = { subdir: '', saveAs: false };

  try {

    const _p = await chrome.storage.local.get(['cf_subdir', 'cf_saveas']);

    _dlPrefs = {

      subdir: String(_p.cf_subdir || '').replace(/[<>:"|?*\x00-\x1f]/g, '').replace(/\//g, '-').replace(/^\.+/, '').trim().slice(0, 40),

      saveAs: _p.cf_saveas === true,

    };

  } catch (e) {}

  diag('dlPrefs', 'subdir="' + _dlPrefs.subdir + '" saveAs=' + _dlPrefs.saveAs);

  const filename = (_dlPrefs.subdir ? _dlPrefs.subdir + '/' : '') + base + '.' + ext;

  try {
    const dlId = await chrome.downloads.download({
      url: blobUrl,
      filename,
      conflictAction: 'uniquify',
      saveAs: _dlPrefs.saveAs,
    });
    /* ★ 必须等下载真正结束再收尾（否则会截断文件，见 waitDownloadDone 的注释） */
    const fin = await waitDownloadDone(dlId);
    if (!fin.ok) {
      finishError(id, { kind: 'download_' + fin.state, reason: fin.reason || '' });
      return null;
    }
    let realBytes = 0;
    try { const [it] = await chrome.downloads.search({ id: dlId }); realBytes = (it && (it.fileSize || it.bytesReceived)) || 0; } catch (e) {}

    /* TINY_OUTPUT_GUARD：产物只有几 KB 一律判失败。
       实测 YouTube "Me at the zoo" 落盘 3KB、Kick 直播落盘 7KB，
       而 worker 报的是 ending="end_of_file"（技术上的成功），
       于是上一轮「非 end_of_file 即失败」那道检查拦不住 ——
       用户拿到的是一个「完成」但根本打不开的 3KB 文件。
       真实视频哪怕 1 秒 144p 也有几十 KB。
     阈值从 4KB 提到 16KB：4KB 太松，实测 Kick 直播落盘 7168B 照样躲过去了，
     而 7KB 的视频同样打不开。 */
    if (realBytes > 0 && realBytes < 16384) {
      diag('tinyOutput', filename + ' ' + realBytes + 'B —— 空产物，判失败');
      try { await chrome.downloads.removeFile(dlId); } catch (e) {}
      try { await chrome.downloads.erase({ id: dlId }); } catch (e) {}
      finishError(id, { kind: 'empty_output', reason: '产物仅 ' + realBytes + ' 字节，判定为空' });
      return null;
    }
    state.downloaded[id] = {
      has_drm: false,
      downloaded_id: 'ded_' + crypto.randomUUID(),
      path: filename,
      browser_download_id: dlId,
      media_hash: task.media_hash || '',
      download_timestamp: Date.now(),
      bytes: realBytes,
    };
    delete state.downloading[id];
    saveState(true);
    dbg('已落盘 ' + filename + ' (browser id ' + dlId + ', ' + Math.round(realBytes / 1024) + 'KB, ' + fin.state + ')');
    diag('saved', filename + ' ' + Math.round(realBytes / 1024) + 'KB ' + fin.state);
    return dlId;
  } catch (e) {
    // 落盘失败要给出**可读原因**，不能静默
    finishError(id, { kind: 'save_failed', reason: String((e && e.message) || e) });
    return null;
  } finally {
    /* ★ 收尾两件事（旧实现 ru() 也做，我最初漏了）：
       ① 删掉 OPFS 里的临时文件 —— 不删会一直占空间，且下次 open 可能撞锁
       ② 让 worker 回收 blob URL
       注意：这里能安全执行是因为上面 `await waitDownloadDone(...)` 已经等浏览器读完，
       提前执行会截断文件（早期版本实测过）。 */
    if (internalName) {
      try { await (await navigator.storage.getDirectory()).removeEntry(internalName); }
      catch (e) { dbg('removeEntry(' + internalName + ') 失败: ' + e); }
    }
    toWorker('revoke_blob_url', { blob_url: blobUrl, internal_filename: internalName });
  }
}

/* ═══════════════════════ 媒体发现引擎 ═══════════════════════
   这是 SW 里最大的一块，也是我最初漏掉的部分。
   实测证据：旧 SW 里 chrome.webRequest 出现 5 次（onResponseStarted ×2），
   而 w3schools 的普通 MP4 **不是**注入脚本上报的 —— 是 SW 自己嗅出来的。

   两段式（照抄旧实现的职责划分，实现自己写）：
     ① onSendHeaders   → 记下每个 requestId 的请求头（后续下载要原样带上）
     ② onResponseStarted → 看 URL 与响应头，判定类型，构造 Media

   产出的 Media 形状**必须**和旧实现一致（实测 dump 自 discovered-sample.json）：
     { cache, discovery_timestamp_ms, duration, extension, filename, has_drm, hash,
       initiator, is_youtube, libav_demuxer, playlist[], preferred_entry,
       sent_headers[], supports_byte_ranges, thumbnail_url, title, type }
     playlist[] = { av:{audio,video}, demuxer, quality:{bitrate,size}, size }
   普通直链 MP4 的 type 是 **'http_playlist'**（上游的历史命名，不是笔误）。
   ═════════════════════════════════════════════════════════════ */

/** 请求头缓存：requestId → { ts, headers }，10 分钟过期 */
const hdrCache = new Map();
const HDR_TTL = 600000;
const WATCH_TYPES = ['xmlhttprequest', 'media', 'main_frame', 'sub_frame', 'other'];
const WATCH_URLS = ['<all_urls>'];

/** 稳定的数字 hash（与旧实现的算法无关，只要稳定且是数字即可 —— UI 只校验格式） */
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

/** 从 URL 猜扩展名 */
function guessExt(url) {
  const m = /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(url);
  if (m) {
    const e = m[1].toLowerCase();
    if (['mp4', 'm4v', 'webm', 'mkv', 'mov', 'flv', 'ts', 'm4s'].includes(e)) return e;
  }
  return 'mp4';
}

function headerValue(headers, name) {
  const n = String(name).toLowerCase();
  for (const h of headers || []) if (String(h.name).toLowerCase() === n) return h.value || '';
  return '';
}

/** 把捕获到的请求头转成「发给 worker 的 headers 数组」 */
function toSentHeaders(list) {
  const out = [];
  for (const h of list || []) {
    const n = String(h.name || '');
    if (!n || /^(host|connection|content-length|accept-encoding|origin|cookie|referer|sec-|user-agent)$/i.test(n)) continue;
    out.push([n, String(h.value || '')]);
  }
  return out;
}

/** 把捕获到的请求头转成 fetch 用的 Headers（用于 SW 取主清单）。
    比 toSentHeaders 宽松：**保留 referer / origin / cookie** —— 很多站点的清单
    校验 referer，不带会 403。只剔除传输层相关的那几个。 */
function toFetchHeaders(list) {
  const h = new Headers();
  for (const x of list || []) {
    const n = String(x.name || '');
    if (!n || /^(host|connection|content-length|accept-encoding|sec-|user-agent)$/i.test(n)) continue;
    try { h.append(n, String(x.value || '')); } catch (e) {}
  }
  return h;
}

/** 已处理过的 HLS 主清单（同一份只解析一次，避免 onResponseStarted 重复触发时反复 fetch） */
const hlsSeen = new Set();
/** 正在校验的无扩展名 DASH 清单：只挡并发请求，已发现条目仍按 state 去重。 */
const dashPending = new Set();

/** 组装一个 Media（serde 包装由 saveState 统一处理，这里给普通对象） */
function buildMedia({ tabId, url, mime, size, headers, ranges, filename, type }) {
  const audioOnly = /^audio\//i.test(String(mime || '')) || (!/^video\//i.test(String(mime || '')) && /\.(mp3|m4a|ogg|oga|flac|wav|aac)(?:[?#]|$)/i.test(url));
  const audioMime = String(mime || '').split(';')[0].trim().toLowerCase();
  const audioExt = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/x-flac': 'flac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm', 'audio/aac': 'aac' };
  const ext = audioOnly ? (audioExt[audioMime] || (/\.(mp3|m4a|ogg|oga|flac|wav|aac|webm)(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase()) || 'mp3') : (guessExt(url) || 'mp4');
  const demuxer = audioOnly ? (ext === 'm4a' ? 'mp4' : ext === 'oga' ? 'ogg' : ext) : (ext === 'webm' ? 'webm' : 'mp4');
  const hash = 'media_hash_' + numericHash(url + ext);
  const entry = {
    av: { audio: audioOnly ? url : false, video: audioOnly ? false : url },
    demuxer,
    quality: { bitrate: null, size: null },
  };
  if (size > 0) entry.size = size;
  return {
    cache: 'default',
    discovery_timestamp_ms: Date.now(),
    duration: 'unknown',
    extension: ext,
    filename: filename || '',
    has_drm: false,
    hash,
    initiator: '',
    is_youtube: false,
    libav_demuxer: demuxer,
    playlist: [entry],
    preferred_entry: null,
    sent_headers: toSentHeaders(headers),
    supports_byte_ranges: !!ranges,
    thumbnail_url: null,
    title: null,
    type: type || 'http_playlist',
    __tabId: tabId,          // 内部用，写库前删掉
  };
}

/** 判定响应是不是媒体；是就入库 */
/* ★ PAGE_META_ASK（2026-10-11，借鉴 ext-ytt）：网络层嗅探的条目 title/thumbnail_url 为空时，
   用 `chrome.tabs.sendMessage(tabId,{type:'CF_PAGE_META'})` **按需问页面**（竞品 background.js:126 同款），
   由页面脚本（injected/clipforge-generic-hls.js）应答标题/封面。
   ⛔ 绝不用 chrome.scripting.executeScript：实测在嗅探热路径上注入脚本会让列表页 2 个视频只入库 1 条、
   回归 7/8→5/8（见 AGENTS.md）。消息是轻量的，且下面做了「同 tab 5s 内只问一次 + 失败也记」的节流。 */
const PAGE_META = {};
function askPageMetaAsync(media, tabId, pageKey, attempt = 0) {
  try {
    if (!media) return;
    const t = String(tabId);
    const c = PAGE_META[t];
    const mediaUrl = media.playlist?.[0]?.av?.video || '';
    const apply = v => {
      if (!v) return;
      if (!media.title && v.title) media.title = v.title;
      if (!media.thumbnail_url && v.thumb) media.thumbnail_url = v.thumb;
      if (v.mediaUrl && mediaUrl && v.width > 0 && v.height > 0) {
        try {
          const u = new URL(mediaUrl);
          if (u.origin + u.pathname === v.mediaUrl) {
            for (const entry of media.playlist || []) {
              if (entry.av?.video === mediaUrl) entry.quality.size = { width: v.width, height: v.height };
            }
            if (v.duration > 0) media.duration = v.duration;
          }
        } catch (e) {}
      }
    };
    /* ★ PAGE_META_STALE（2026-10-13 用户报「点了暂停后，再点页面其它视频，就读取不到视频了」）：
       原来这里 5s 内**无条件复用**上一次问到的标题/封面 —— YouTube 站内换视频是 SPA（tab 不变、文档不变的情况下 URL 变），
       新视频新嗅到的条目于是被填上**上一个视频的页面标题** → 面板里所有条目同标题 →
       keyOf 的 TITLE_FIRST 同键 → 并成一行（行键=旧标题、档位并集），用户看到"新视频读取不到"。
       实测：9 条媒体并成 1 行、键=上一视频标题、档位 45→76。
       修法：缓存记 documentUrl，只有**同一文档**才复用；documentUrl 拿不到时窗口收紧到 1s（宁可不复用）。 */
    const _k = String(pageKey || '');
    if (!attempt && c && c.mediaUrl === mediaUrl && ((_k && c.key === _k && Date.now() - c.at < 5000) || (!_k && Date.now() - c.at < 1000))) {
      try { diag('pageMetaReuse', 'tab=' + t + ' key=' + _k.slice(0, 50)); } catch (e) {}
      apply(c.v);
      return;
    }
    chrome.tabs.sendMessage(Number(t), { type: 'CF_PAGE_META', mediaUrl }, (r) => {
      const v = (r && r.ok) ? { title: String(r.title || ''), thumb: String(r.thumb || ''), mediaUrl: r.mediaUrl || '', width: Number(r.width) || 0, height: Number(r.height) || 0, duration: Number(r.duration) || 0 } : null;
      PAGE_META[t] = { at: Date.now(), v, key: _k, mediaUrl };
      if (c && _k && c.key && c.key !== _k) { try { diag('pageMetaStale', 'tab=' + t + ' old=' + String(c.key).slice(0, 45) + ' new=' + _k.slice(0, 45)); } catch (e) {} }
      apply(v);
      if (mediaUrl && attempt < 2 && (!v?.width || !v?.thumb)) {
        setTimeout(() => askPageMetaAsync(media, tabId, pageKey, attempt + 1), 1500);
      }
      /* ★ 用防抖 saveStateSoon()（**不要**传 true）：异步补标题若立即写盘，会与入库竞争，
         实测让列表页 2/3 个视频只入库 1 条（verify-stableid-local n=2/n=3 失败）。 */
      if (v) { try { saveStateSoon(); } catch (e) {} }
    });
  } catch (e) {}
}
function isSignedAdaptiveMp4Segment(url, mime, responseLen) {
  if (!/^video\/mp4(?:\s*;|$)/i.test(String(mime || ''))) return false;
  /* Content-Length describes the segment body even when the complete rendition is much larger.
     Keep the bound above observed adaptive chunks (up to ~9 MB), while leaving 20 MB low-quality files available. */
  if (!(Number(responseLen) > 0 && Number(responseLen) < 16 * 1024 * 1024)) return false;
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'https:'
      && /~hmac=[^/]+/i.test(u.pathname)
      && /psid%3d[^/]+/i.test(u.pathname);
  } catch { return false; }
}
function isHlsManifestResponse(url, mime) {
  return /\.m3u8(?:$|[?#])/i.test(String(url || ''))
    || /^application\/(?:x-mpegurl|vnd\.apple\.mpegurl)(?:\s*;|$)/i.test(String(mime || ''));
}

async function inspectResponse(d) {
  /* ★ TABID_MINUS_ONE：播放器在 iframe / Web Worker 里发请求时，
     webRequest 给的 tabId 是 **-1**，而这里原来第一行就
  if (!tabId || tabId < 0) { diag('sniffReject', 'no-tabId raw=' + (d && d.tabId) + ' ' + String((d && d.url) || '').slice(0, 50)); return; }
     直接丢弃 —— 于是这类站点的媒体永远发现不了。

     实测 dailymotion：页面确实请求了
       https://cdndirector.dailymotion.com/cdn/manifest/video/x2jvvep.m3u8
     但 discovered 是空的、inspectResponse 的 sniff 诊断 0 条（压根没被调用）。

     修法：tabId 为 -1 时，退回「当前活动标签页」——
     媒体总是为某个可见页面服务的，归到当前标签页比丢掉合理得多。 */
  let tabId = d.tabId;
  if (tabId == null || tabId < 0) tabId = (curTab && curTab.tabId != null && curTab.tabId >= 0) ? curTab.tabId : -1;
  /* SNIFF_TRACE：只记「像媒体请求」的（m3u8 / mpd / 音视频后缀）。
     否则普通页面几百个请求会冲光 300 条的日志上限，真正的线索反而没了。
     留着的价值：dailymotion 就是靠它一眼看出 CDN 回了 403 ——
       type=xmlhttprequest tabId=2145739385 st=403
       https://cdndirector.dailymotion.com/cdn/manifest/video/x2jvvep.m3u8?sec=…
     从而确认「是站点侧 403，不是我们没嗅探到」。 */
  try {
    const u = String((d && d.url) || '');
    /* SNIFF_LOG_MEDIA_MIME：很多站点的媒体 URL 没有扩展名（实测抖音 
       https://v26-web.douyinvod.com/…/video/tos/cn/tos-cn-ve-… 是 448MB 的 video/mp4，
       却因为不带 .mp4 而在诊断里完全隐形，排查时误以为「嗅探没触发」）。
       所以除了 URL 后缀，也看响应头 MIME。 */
    const _rh0 = d.responseHeaders || [];
    const _ct0 = (() => { for (const h of _rh0) if (String(h.name).toLowerCase() === 'content-type') return String(h.value || '').toLowerCase(); return ''; })();
  const url0 = String((d && d.url) || '');
    if (/\.(m3u8|mpd)(?:$|\?)/i.test(u) || /\.(mp4|webm|m4a|mkv)(?:$|\?)/i.test(u) || /^(video|audio)\//i.test(_ct0) || /^application\/(?:x-mpegurl|vnd\.apple\.mpegurl)/i.test(_ct0)) {
      diag('sniff', 'type=' + (d && d.type) + ' tabId=' + (d && d.tabId)
        + ' st=' + (d && d.statusCode) + ' ' + u.slice(0, 90));
    }
  } catch (e) {}
  if (!tabId || tabId < 0) return;
  const url = d.url || '';
  if (!/^https?:/i.test(url)) return;

  const rec = hdrCache.get(d.requestId);
  const headers = rec ? rec[1] : [];
  const rh = d.responseHeaders || [];
  const mime = String(headerValue(rh, 'content-type') || '').toLowerCase();
  const len = parseInt(headerValue(rh, 'content-length') || '0', 10) || 0;
  /* SIZE_FROM_CONTENT_RANGE：206 部分响应的 content-length 只是**这一段**的大小，
     真实总大小在 content-range 里（bytes 0-204799/448200000）。
     实测抖音：视频元素发 Range 请求，200KB 的分片被记成整个视频的体积，
     面板显示 "MP4 · 0.2 MB"（实际 448MB），更小的分片还会被 8KB/16KB 兜底误杀。 */
  const _cr = String(headerValue(rh, 'content-range') || '');
  const _crTotal = (() => { const m = /\/(\d+)\s*$/.exec(_cr); return m ? Number(m[1]) : 0; })();
  const fullLen = _crTotal > 0 ? _crTotal : len;
  const ranges = /bytes/i.test(headerValue(rh, 'accept-ranges') || '') || d.statusCode === 206;
  const disp = headerValue(rh, 'content-disposition') || '';
  const fnMatch = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(disp);
  const filename = fnMatch ? decodeURIComponent(fnMatch[1]) : '';

  // ① HLS：SW 侧取回主清单并解析（不解析的话 TED 这类站点直接 0 found，实测）
  if (isHlsManifestResponse(url, mime)) {
    const key = 'hls:' + url;
    if (hlsSeen.has(key)) return;
    hlsSeen.add(key);
    try {
      const r = await fetch(url, { headers: toFetchHeaders(headers), cache: 'default' });
      if (!r.ok) { dbg('HLS 主清单拉取失败 HTTP ' + r.status); return; }
      const text = await r.text();
      const media = await buildHlsMedia({ url, text, headers });
      if (!media) {
        /* ★ HLS_REJECT_DIAG：判 no-variant 时把 text 特征带出来。
           背景（X 下载失败的根因之一）：日志里那条 reject 的 URL 被 slice(0,60) 截断，
           分不清当时取到的是「主清单」（该有 #EXT-X-STREAM-INF）还是「媒体清单」（只有 #EXTINF）。
           带上特征就能一次分辨：
             len 小且无 STREAM-INF → 取到媒体清单，解析器该支持单档（通用缺口）
             len 异常              → 响应被改写（Range/Accept-Encoding），要放开头诊断
           ⚠ 这个 diag 必须**只在 !media 时打** —— 曾经无条件执行，
             把成功解析的主清单也刷成 sniffReject「hls-no-variant」假告警，
             误导排查方向好几轮（实测 X：5 档全解析成功却满屏 reject）。 */
        diag('sniffReject', 'hls-no-variant ' + url.slice(0, 60)
          + ' [len=' + text.length
          + ' streamInf=' + (/^\s*#EXT-X-STREAM-INF/m.test(text) ? 1 : 0)
          + ' extinf=' + (/#EXTINF:/.test(text) ? 1 : 0)
          + ' head=' + JSON.stringify(String(text).slice(0, 50)) + ']');
        return;
      }
      media.initiator = d.initiator || '';
      const t = String(tabId);
      if (!state.discovered[t]) state.discovered[t] = { media: {}, meta: {} };
      if (state.discovered[t].media[media.hash]) {
        /* SNiff_TS_REFRESH：SPA 跳转再回来时同 URL 命中去重 —— 不刷新时间戳，
           面板的 NAV_STALE_MASK 会把回访页的媒体永久藏掉。播放中的流会持续目击，
           时间戳随之自愈。 */
        try {
          const _hit = state.discovered[t].media[media.hash];
          const _obj = (_hit && _hit.__serde_val && typeof _hit.__serde_val === 'object') ? _hit.__serde_val : _hit;
          if (_obj && typeof _obj === 'object') { _obj.discovery_timestamp_ms = Date.now(); saveStateSoon(); }
        } catch (e) {}
        return;
}
      state.discovered[t].media[media.hash] = media;
      saveStateSoon(true);   /* 新媒体立即落盘，面板少等 400ms */
      askPageMetaAsync(media, tabId, d.documentUrl || '');   /* ★ 借鉴 ext-ytt：按需问页面要标题/封面（轻量消息，不阻塞） */
      dbg('嗅探到 HLS tab=' + t + ' 档位=' + media.playlist.length + ' ' + url.slice(0, 70));
    } catch (e) { dbg('HLS 解析失败: ' + e); }
    return;
  }
  /* EXTENSIONLESS_DASH：有些站点把 DASH 清单放在不带 .mpd 的地址。
     注入侧只能按 URL 后缀发现；这里复用 webRequest 的精确 MIME，再回取响应，
     只有 2xx 且 XML 根节点确实是 MPD 才入库。普通 XML/API、403 挑战页不会变成下载行。
     有 .mpd 后缀的原路径仍交给通用注入脚本处理，避免重复入库。 */
  const extensionlessDash = !/\.mpd(?:$|[?#])/i.test(url)
    && /^application\/dash\+xml(?:\s*;|$)/i.test(mime);
  if (extensionlessDash) {
    const status = Number(d.statusCode) || 0;
    if (status < 200 || status >= 300) return;
    const key = String(tabId) + ':dash:' + url;
    const mediaHash = 'media_hash_' + numericHash(url);
    const existing = state.discovered[String(tabId)]?.media?.[mediaHash];
    if (dashPending.has(key)) return;
    if (existing) {
      try {
        const target = existing && existing.__serde_val ? existing.__serde_val : existing;
        if (target && typeof target === 'object') target.discovery_timestamp_ms = Date.now();
        saveStateSoon();
      } catch (e) {}
      return;
    }
    dashPending.add(key);
    try {
      const r = await fetch(url, { headers: toFetchHeaders(headers), cache: 'default' });
      if (!r.ok) { dashPending.delete(key); return; }
      const text = String(await r.text()).replace(/^\uFEFF/, '').trimStart();
      const xmlHead = text.replace(/^(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*/i, '');
      if (!/^<(?:[A-Za-z_][\w.-]*:)?MPD(?:\s|>)/.test(xmlHead)) {
        dashPending.delete(key);
        diag('sniffReject', 'dash-invalid-manifest');
        return;
      }
      const media = {
        cache: 'default',
        discovery_timestamp_ms: Date.now(),
        duration: 0,
        filename: null,
        has_drm: false,
        hash: mediaHash,
        initiator: d.initiator || '',
        is_youtube: false,
        master_url: url,
        playlist: [],
        preferred_entry: null,
        sent_headers: toSentHeaders(headers),
        subtitles: null,
        thumbnail_url: null,
        title: null,
        type: 'mpd_playlist',
      };
      const t = String(tabId);
      if (!state.discovered[t]) state.discovered[t] = { media: {}, meta: {} };
      state.discovered[t].media[media.hash] = media;
      dashPending.delete(key);
      saveStateSoon(true);
      askPageMetaAsync(media, tabId, d.documentUrl || '');
      dbg('嗅探到 extensionless DASH tab=' + t);
    } catch (e) {
      dashPending.delete(key);
      diag('sniffReject', 'dash-manifest-read-failed');
    }
    return;
  }
  if (/\.mpd(\?|#|$)/i.test(url) || /dash/i.test(mime)) { diag('sniffReject', 'dash-not-implemented ' + url.slice(0, 60)); return; }

  // ② 普通媒体：content-type 是 video/audio，或浏览器标了 type=media
  // ② 普通媒体。TIGHTEN_MEDIA_MATCH：收紧判定，别把非视频的小资源当媒体。
  //
  // 原来这行把 `d.type === 'media'` 也算媒体 —— 太宽：Chrome 把任何
  // 「媒体元素正在加载的东西」（含通知短音效、WebAudio 缓冲）都归为 media，
  // 于是 6KB 的碎片也被收成一条视频。实测 YouTube 面板因此出现 4 行垃圾：
  // http_playlist / title 空 / duration=unknown（unknown 又让面板标成 LIVE）/
  // size 6529·6953·6167·6636。
  const MIME_OK = /^(video|audio)\//i.test(mime);
  const EXT_OK = /\.(mp4|m4a|m4v|webm|mkv|mov|mp3|ogg|oga|flac)(\?|#|$)/i.test(url);
  const isMedia = MIME_OK || (d.type === 'media' && EXT_OK);
  if (!isMedia) { diag('sniffReject', 'not-media mime=' + mime + ' type=' + (d && d.type) + ' ' + url.slice(0, 50)); return; }
  // 排除分段（.ts/.m4s 分片不该单独成条）
  if (/\.(ts|m4s|aac)(\?|#|$)/i.test(url) && fullLen < 4 * 1024 * 1024) { diag('sniffReject', 'segment ' + Math.round(fullLen / 1024) + 'KB ' + url.slice(0, 46)); return; }
  // 自适应 MP4 分片可能带文件扩展名；按响应体大小和签名标记过滤，不依赖 URL 后缀。
  if (isSignedAdaptiveMp4Segment(url, mime, len)) { diag('sniffReject', 'adaptive-signed-segment ' + Math.round(len / 1024) + 'KB ' + url.slice(0, 56)); return; }
  /* ★ X_SEGMENT_EXCLUDE：X(Twitter) 的分片形态是 `/vid/<codec>/<start_ms>/<end_ms>/<res>/x.mp4`
     或 `/aud/mp4a/<start_ms>/<end_ms>/<bitrate>/x.m4a` —— 那两个数字是**起止毫秒**，
     一段只有 3 秒。上一行只排除 .ts/.m4s/.aac 后缀，X 的分片是 .mp4/.m4a，**没被覆盖**，
     于是「3 秒分片被当成整条视频」→ 下载必然 size_short got:0（用户实测）。
     实测形态（网络抓包 18 条）：
         /vid/avc1/42000/45000/3838x2160/xxx.m4s
         /aud/mp4a/42000/45000/128000/xxx.m4a
         /vid/avc1/0/0/478x270/x.mp4（#EXT-X-MAP 初始化分片，实测仅 898 字节）
     不误伤正经直链：普通 mp4 是 `/path/file.mp4`，没有「编码/数字/数字/分辨率」这一层。 */
  if (/(?:^|\/)vid\/[a-z0-9]+\/\d+\/\d+\/\d+x\d+\//i.test(url)
      || /(?:^|\/)aud\/[a-z0-9]+\/\d+\/\d+\/\d+\//i.test(url)) {
    diag('sniffReject', 'x-segment ' + (fullLen || 0) + 'B ' + url.slice(0, 70));
    return;
  }
  /* ★ RANGE_SEGMENT_EXCLUDE（2026-10-10 实测，用户截图：facebook Reels 详情页面板铺 255 行）：
     DASH 字节段请求长这样：
       https://scontent-…fbcdn.net/o1/v/t2/…mp4?…&efg=…&bytestart=944&byteend=294170
     bytestart/byteend 是 Range 参数（每段 13KB~300KB），Reels 流预加载会拉几百段
     （实测单 tab 254 条，efg 解码出七八个 video_id）——每段被当成独立视频列一行。
     带这两个参数的一律是分片、不是完整文件；完整文件走 mpd/站点规则行。 */
  if (/[?&]bytestart=\d+/i.test(url) && /[?&]byteend=\d+/i.test(url)) {
    diag('sniffReject', 'range-segment ' + (fullLen || 0) + 'B ' + url.slice(0, 60));
    return;
  }
  /* 体积兜底：< 8KB 的「视频」不可能是用户要下的东西 */
  if (fullLen > 0 && fullLen < 8192) { diag('sniffReject', 'too-small ' + fullLen + 'B ' + url.slice(0, 50)); return; }

  const media = buildMedia({ tabId, url, mime, size: fullLen, headers, ranges, filename, type: 'http_playlist' });
  delete media.__tabId;
  /* ★ SITE_SCOPE / ORIGIN（P0′，2026-10-10）：
     嗅探条目必须带「属于哪个站」+ 来源标记 ——
       · site_host = 该标签**当前页面**的 host（webNavigation 维护的 state.tabHost）；
       · origin='sniff' → 主框架**跨站导航时直接清掉**这批条目。
     这正是上游 ext-ytt 的做法（background.js 原文：「页面导航/关闭时清掉，
     避免把上一个站点的媒体带到下一个」`SNIFF.delete('t'+tabId)`）。
     嗅探数据本就随页面播放产生，导航后重来没有任何损失；比"只打标过滤"可靠得多
     （实测只打标时 31 条里只过滤掉 1 条，泄漏依旧）。 */
  try {
    media.site_host = hostOf((state.tabHost && state.tabHost[String(tabId)]) || '') || '';
    media.origin = 'sniff';
  } catch (e) {}
  const t = String(tabId);
  if (!state.discovered[t]) state.discovered[t] = { media: {}, meta: {} };
  if (state.discovered[t].media[media.hash]) {
    /* SNiff_TS_REFRESH：SPA 跳转再回来时同 URL 命中去重 —— 不刷新时间戳，
       面板的 NAV_STALE_MASK 会把回访页的媒体永久藏掉。播放中的流会持续目击，
       时间戳随之自愈。 */
    try {
      const _hit = state.discovered[t].media[media.hash];
      const _obj = (_hit && _hit.__serde_val && typeof _hit.__serde_val === 'object') ? _hit.__serde_val : _hit;
      if (_obj && typeof _obj === 'object') { _obj.discovery_timestamp_ms = Date.now(); saveStateSoon(); }
    } catch (e) {}
    return;
}   // 已发现过
  state.discovered[t].media[media.hash] = media;
  saveStateSoon(true);   /* 同上 */
  askPageMetaAsync(media, tabId, d.documentUrl || '');   /* ★ 借鉴 ext-ytt：按需问页面要标题/封面（轻量消息，不阻塞） */
  diag('discovered', 'tab=' + t + ' ' + mime + ' ' + Math.round(len / 1024) + 'KB ' + url.slice(0, 70));
}

/* ★ ICON_CLICK_OPEN_PANEL（根因修复）：实测 SW 里没有任何 action.onClicked 监听，
   而 manifest 也没有 default_popup —— 于是「点图标什么都不发生」。
   这里补上：图标点击是用户手势（实测无手势调 sidePanel.open 会抛
   "may only be called in response to a user gesture"），所以在这个上下文里 open() 有效。
   弹窗存在时浏览器优先弹窗、不会走到这里；弹窗为空时这里直接开右侧栏。
   失败兜底：把弹窗装回去，保证下一次点击一定有反应。 */
try {
  chrome.action.onClicked.addListener(async (tab) => {
    const winId = tab && tab.windowId != null
      ? tab.windowId
      : ((await chrome.windows.getLastFocused().catch(() => null)) || {}).id;
    /* 唯一通路：先 enable（「收回」会把侧栏 enabled 置 false，那时行为标志也打不开），
       再 open —— 图标点击本身是用户手势。失败重试一次（手势传播/时序）。 */
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await chrome.sidePanel.setOptions({ enabled: true });
        await chrome.sidePanel.open({ windowId: winId });
        return;                                     // 停靠成功
      } catch (e) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    /* 两次都失败：装回弹窗兜底，保证「点了永远有东西出现」。
       弹窗页启动时会立刻清空这个设置（SELF_HEAL_DOCK），下一次点击继续尝试停靠。 */
    try { await chrome.action.setPopup({ popup: '/content/popup.html' }); } catch (e) {}
  });
} catch (e) {}

let discoveryArmed = false;
function installDiscovery() {
  if (discoveryArmed) { diag('discovery', '已装过，跳过重复注册'); return; }
  discoveryArmed = true;
  diag('discovery', '注册（首次）');
  try {
    chrome.webRequest.onSendHeaders.addListener((d) => {
      const now = Date.now();
      if (hdrCache.size > 4000) hdrCache.clear();      // 防止无限增长
      if (d.requestHeaders) hdrCache.set(d.requestId, [now, d.requestHeaders]);
      // 顺手清理过期项
      for (const [k, v] of hdrCache) if (now - v[0] > HDR_TTL) hdrCache.delete(k);
    }, { urls: WATCH_URLS, types: WATCH_TYPES }, ['requestHeaders', 'extraHeaders']);
    dbg('已注册 onSendHeaders');
  } catch (e) { dbg('注册 onSendHeaders 失败: ' + e); }

  try {
    chrome.webRequest.onResponseStarted.addListener((d) => {
      inspectResponse(d).catch((e) => diag('sniffReject', 'INSPECT_ERR_TRACE ' + String((e && e.message) || e).slice(0, 120)));
    }, { urls: WATCH_URLS, types: WATCH_TYPES }, ['responseHeaders', 'extraHeaders']);
    dbg('已注册 onResponseStarted');
  } catch (e) { dbg('注册 onResponseStarted 失败: ' + e); }
}

/* ═════════════════ HLS(m3u8) 主清单解析 ═════════════════
   为什么必须做：实测 TED 这类站点在旧 SW 下能识别，靠的就是 SW 自己在
   onResponseStarted 里抓到 .m3u8、取回主清单、解析出各档位与音轨配对。
   我最初对 .m3u8 是「记一行日志就 return」→ TED 直接 0 found（真回归）。
   （通用注入脚本 clipforge-generic-hls.js 也做 HLS，但它只能看到
     performance 里的请求；TED 的主清单不在其中，必须由 SW 兜住。）

   产出的 Media 形状严格对齐旧实现（dump 自真实 discovered，见 hls-sample-raw.json）：
     type:'m3u8_playlist', master_url, subtitles, duration(秒),
     playlist[i] = { audio_language, av:{audio,video}, demuxer,
                     quality:{ bitrate, size:{height,width} } }
   ═══════════════════════════════════════════════════════ */

/** 解析主清单文本 → { variants:[], audios:[], subtitles:[] } */
function parseHlsMaster(text, baseUrl) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const abs = (u) => { try { return new URL(u, baseUrl).href; } catch (e) { return u; } };
  const audios = [];
  const variants = [];
  const subtitles = [];
  let pending = null;                      // 上一条 STREAM-INF 的属性
  for (const ln of lines) {
    if (ln.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrList(ln.slice('#EXT-X-MEDIA:'.length));
      const item = {
        type: a.TYPE || '', group: a['GROUP-ID'] || '', name: a.NAME || '',
        lang: a.LANGUAGE || '', def: a.DEFAULT === 'YES',
        uri: a.URI ? abs(a.URI) : '',
      };
      if (item.type === 'AUDIO') audios.push(item);
      else if (item.type === 'SUBTITLES') subtitles.push({ ...item, uri: item.uri });
      continue;
    }
    if (ln.startsWith('#EXT-X-STREAM-INF:')) { pending = parseAttrList(ln.slice('#EXT-X-STREAM-INF:'.length)); continue; }
    if (ln.startsWith('#')) continue;
    if (pending) { variants.push({ attrs: pending, uri: abs(ln) }); pending = null; }
  }
  return { variants, audios, subtitles };
}

/** 解析 HLS 属性列表：KEY=VALUE,KEY="VALUE",... */
function parseAttrList(s) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) {
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** 从变体清单累加 EXTINF 得到时长（秒）。失败返回 'unknown' */
async function hlsDuration(url, headers) {
  try {
    const r = await fetch(url, { headers, cache: 'default' });
    if (!r.ok) return 'unknown';
    const t = await r.text();
    let sum = 0;
    for (const m of t.matchAll(/#EXTINF:\s*([\d.]+)/g)) sum += Number(m[1]) || 0;
    return sum > 0 ? sum : 'unknown';
  } catch (e) { return 'unknown'; }
}

/** 由主清单构造 Media（普通对象，交给 serdeMedia 包装） */
async function buildHlsMedia({ url, text, headers }) {
  const { variants, audios, subtitles } = parseHlsMaster(text, url);
  if (!variants.length) return null;
  // 音轨按 group 分组，组内取 DEFAULT 或第一条
  const audioByGroup = {};
  for (const a of audios) {
    if (!audioByGroup[a.group]) audioByGroup[a.group] = a;
    else if (a.def) audioByGroup[a.group] = a;
  }
  const playlist = variants.map((v) => {
    const group = v.attrs.AUDIO || '';
    const au = group ? audioByGroup[group] : null;
    let size = null;
    const res = v.attrs.RESOLUTION || '';
    const rm = /^(\d+)x(\d+)$/.exec(res);
    if (rm) size = { width: Number(rm[1]), height: Number(rm[2]) };
    return {
      audio_language: au ? (au.lang || null) : null,
      av: { audio: au && au.uri ? au.uri : false, video: v.uri },
      demuxer: 'mp4',
      quality: {
        bitrate: v.attrs.BANDWIDTH ? Number(v.attrs.BANDWIDTH) : null,
        size,
      },
    };
  });
  // 时长：取第一档变体（原来用变体的 EXTINF 求和）
  /* ★ DUR_HEADERS_FIX：headers 是 webRequest 的原始 requestHeaders（[{name,value},…] 对象数组），
     不是合法 HeadersInit —— 直接塞 fetch 会抛 TypeError → catch → 'unknown' →
     combinedSizeMB 的 bw×duration 兜底恒 0 → total_bytes=0 → 进度条全程 Starting…（X 实测）。
     master 那次 fetch 在 inspectResponse 里用过 toFetchHeaders，这里漏了，补齐。 */
  const duration = await hlsDuration(playlist[0].av.video, toFetchHeaders(headers));
  return {
    cache: 'default',
    discovery_timestamp_ms: Date.now(),
    duration,
    filename: null,
    has_drm: false,
    hash: 'media_hash_' + numericHash(url),
    initiator: '',
    is_youtube: false,
    master_url: url,
    playlist,
    preferred_entry: null,
    sent_headers: toSentHeaders(headers),
    subtitles: subtitles.length ? subtitles : null,
    thumbnail_url: null,
    title: null,
    type: 'm3u8_playlist',
  };
}

/* ═════════════════ 准备阶段：用 declarativeNetRequest 注入请求头 ═════════════════
   这是旧实现 tu() 在派发下载**之前**做的事，我最初整个漏掉了。
   机制（逆向自旧实现，见 extract-dnr.mjs）：
     ① 从媒体捕获到的请求头里挑出**需要注入的**子集（只有这 5 类）：
          /^Sec-/i  /^Cookie$/i  /^Date$/i  /^Origin$/i  /^Referer$/i
     ② 为下载涉及的每个 URL 注册一条会话规则，把这些头 set 上去；
        条件 resourceTypes 只限 xmlhttprequest（worker 的取流就是它）
     ③ 下载结束后用 removeRuleIds 全部撤掉
   为什么必须做：worker 自己 fetch 分片时不带页面态请求头，
   很多站点（校验 Referer / 需要 Cookie）会直接 403 —— 表现为「能识别但下不动」。
   ═════════════════════════════════════════════════════════════════════ */
const DNR_INJECT = [/^Sec-/i, /^Cookie$/i, /^Date$/i, /^Origin$/i, /^Referer$/i];

/** 从各种形态的 headers 里挑出要注入的 [[name, value], ...] */
function dnrPairs(headers) {
  const out = [];
  const push = (n, v) => { if (n && DNR_INJECT.some((r) => r.test(String(n)))) out.push([String(n), String(v == null ? '' : v)]); };
  if (!headers) return out;
  try {
    if (typeof headers.forEach === 'function' && typeof headers.get === 'function' && !Array.isArray(headers)) {
      headers.forEach((v, n) => push(n, v));                    // Headers 实例
    } else if (Array.isArray(headers)) {
      for (const h of headers) {
        if (Array.isArray(h)) push(h[0], h[1]);                 // [name, value]
        else if (h && typeof h === 'object') push(h.name, h.value);
      }
    } else if (typeof headers === 'object') {
      for (const k of Object.keys(headers)) push(k, headers[k]);
    }
  } catch (e) { dbg('dnrPairs 异常: ' + e); }
  // 同名去重（后出现的覆盖）
  const m = new Map();
  for (const [n, v] of out) m.set(n.toLowerCase() + '\u0000' + n, v);
  return [...m.entries()].map(([k, v]) => [k.split('\u0000')[1], v]);
}


/** 从 m3u8 文本里抽出所有分片 URI（相对清单解析），最多 cap 个 */
async function collectHlsSegments(url, headers, cap) {
  const out = [];
  try {
    const r = await fetch(url, { headers, cache: 'default' });
    if (!r.ok || !r.body) return out;
    const text = await r.text();
    for (const ln of String(text).split(/\r?\n/)) {
      const t = ln.trim();
      if (!t || t.startsWith('#')) continue;
      try { out.push(new URL(t, url).href); } catch (e) {}
      if (out.length >= cap) break;
    }
  } catch (e) { dbg('collectHlsSegments 失败: ' + e); }
  return out;
}

/** 把 Headers/数组/对象统一成 fetch 用的 Headers（保留 referer/cookie/origin/sec-*） */
function headersForFetch(h) {
  const out = new Headers();
  for (const [n, v] of dnrPairs(h)) { try { out.append(n, v); } catch (e) {} }
  return out;
}

/** 从 download_args.headers 里删掉「已交给 DNR 注入」的那些头。
    旧实现 Zm()/Zs() 就是干这个的：不删的话 worker 会再显式发一遍，
    和 DNR 注入的头重复（有的服务器会因为重复头直接拒）。 */
function stripInjectedHeaders(args) {
  try {
    const h = args.headers;
    if (!h) return;
    if (Array.isArray(h)) {
      args.headers = h.filter((x) => {
        const n = Array.isArray(x) ? x[0] : (x && x.name);
        return !n || !DNR_INJECT.some((r) => r.test(String(n)));
      });
    } else if (typeof h === 'object' && typeof h.delete === 'function' && typeof h.keys === 'function') {
      for (const n of [...h.keys()]) if (DNR_INJECT.some((r) => r.test(n))) h.delete(n);
    } else if (typeof h === 'object') {
      for (const k of Object.keys(h)) if (DNR_INJECT.some((r) => r.test(k))) delete h[k];
    }
  } catch (e) { dbg('stripInjectedHeaders 异常: ' + e); }
}

/** 统一入口：算出要注册的 URL 列表（含分片） */
async function prepareHlsHeaders(args, urls, pairs) {
  const cap = 300;                                   // 分片 URL 注册上限（旧实现也有配额）
  const all = [...urls];
  const fh = headersForFetch(args.headers);
  const per = Math.max(20, Math.ceil(cap / Math.max(1, urls.length)));
  for (const u of urls) {
    const segs = await collectHlsSegments(u, fh, per);
    if (segs.length) { all.push(...segs); diag('hlsSegs', String(segs.length) + ' 个分片 ← ' + String(u).slice(-40)); }
  }
  return all;
}

/** 注册注入规则；返回 ruleIds（供清理）。urls 会用「同目录 + 通配」放宽以覆盖分片 */
async function registerDnrRules(urls, pairs) {
  const ids = [];
  try {
    if (!pairs.length) return ids;
    const reqHeaders = pairs.map(([header, value]) => ({ operation: 'set', header, value }));
    const filters = new Set();
    for (const u of urls) {
      if (!u || typeof u !== 'string' || !/^https?:/i.test(u)) continue;
      try { filters.add(new URL('.', u).href + '*'); } catch (e) { filters.add(u); }
    }
    if (!filters.size) return ids;
    const rules = [];
    for (const f of filters) {
      const id = Math.ceil(Math.random() * 1e8);
      ids.push(id);
      rules.push({
        id, priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: reqHeaders },
        condition: { urlFilter: f, resourceTypes: ['xmlhttprequest'] },
      });
    }
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules });
    diag('dnr', 'added ' + rules.length + ' rules, headers=' + pairs.map((p) => p[0]).join(','));
    dbg('已注册 ' + rules.length + ' 条请求头注入规则');
  } catch (e) {
    diag('dnrFail', String((e && e.message) || e).slice(0, 160));
    dbg('注册请求头规则失败: ' + e);
  }
  return ids;
}

/** 撤掉注入规则（下载收尾时必须调用，否则规则会一直挂在会话里影响后续请求） */
async function removeDnrRules(ids) {
  if (!ids || !ids.length) return;
  try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids }); }
  catch (e) { dbg('撤销请求头规则失败: ' + e); }
}

/* ───────────────────────── 消息分发 ───────────────────────── */

/** 媒体发现入库（channel 0 与 1 都会来，见下方说明） */
/* ───────────────────── 站点归属（SITE_SCOPE） ─────────────────────
   背景（2026-10-10 用户截图）：同一标签页跨站导航后，上一站的媒体条目泄漏到新站页面 ——
   实测 bilibili 详情页 → 同标签导航到 https://www.youtube.com/ 后，面板仍列出 bilibili 的行
   （副标题写着 www.bilibili.com），用户截图里 YouTube 主页 10 行混着 www.bilibili.com 的条目。
   根因：`state.discovered[tabId]` 按标签页累积，跨站导航既不清空、也不标归属。
   做法（用户选定「池保留、按站点过滤显示」）：
     · 新条目在 ingestMedia 里记录 site_host（= 入库那一刻页面 host）；
     · **存量条目**（site_host 为空）在首次跨站导航时补标成"刚离开的那个站" ——
       它们确实是旧站入库的，不补标就永远无法被过滤掉（用户浏览器里的历史泄漏条目靠这步一次性收敛）；
     · 面板按 site_host 过滤显示；切回原站自动恢复（池没删）。
   仅在主框架（frameId===0）导航时处理，SPA 内同站切换不受影响。 */
function hostOf(u) {
  try { return String(new URL(String(u || '')).hostname || '').replace(/^www\./, '').toLowerCase(); } catch (e) { return ''; }
}
if (!state.tabHost) state.tabHost = {};
if (!state.tabUrl) state.tabUrl = {};   /* NAV_SAME_HOST：每 tab 上次的完整 URL */
try {
  chrome.webNavigation.onCommitted.addListener(async (d) => {
    try {
      if (!d || d.frameId !== 0 || !d.url) return;
      /* ★ PAGE_META_STALE：主框架导航（整页加载）→ 丢掉该 tab 的页面元数据缓存（SPA 靠 documentUrl 比对兜住） */
      try { delete PAGE_META[String(d.tabId)]; } catch (e) {}
      const tabId = String(d.tabId);
      const nh = hostOf(d.url);
      if (!nh) return;
      /* ★ TABHOST_PERSIST（2026-10-11 实测修复）：`state.tabHost` 原来**只在内存**里 ——
         MV3 SW 空闲约 30s 就休眠，重启后 state 从 storage 恢复时 tabHost 不在其中 →
         `old` 为空 → 下面的跨站清理条件 `if (old && old !== nh …)` **永不成立** → 旧站 sniff
         条目永不被清（verify-isolation 1c 实测 `残留=1`），且 ingestMedia 的
         `media.site_host = hostOf(tabHost[tabId])` 也恒为空（实测 sniff 条目 `{"site":"","origin":"sniff"}`）。
         修法：内存里没有就从 storage.session 兜底读一次，并在每次导航后回写。 */
      let old = state.tabHost[tabId] || '';
      if (!old) {
        try {
          const _r = await chrome.storage.session.get('cf_tab_host');
          const _m = (_r && _r.cf_tab_host) || null;
          if (_m) { state.tabHost = Object.assign({}, _m, state.tabHost || {}); old = _m[tabId] || ''; }
        } catch (e) {}
      }
      const holder = state.discovered[tabId];
      /* ★ NAV_DBG（2026-10-11）：把这次导航 SW 侧看到的关键值落到 storage.session，供探针读取 ——
         用来定性「跨站清理为何没执行」（verify-isolation 1c：旧站 sniff 条目残留）。
         排查时不要再靠猜：直接看 old/nh/hasHolder/mediaLen/origins/willClear 五个值即可。 */
      try {
        const _ml = (holder && holder.media) ? Object.keys(holder.media) : [];
        chrome.storage.session.set({ ['cf_nav_dbg_' + tabId]: {
          at: Date.now(), tabId, old, nh, hasHolder: !!holder, mediaLen: _ml.length,
          origins: _ml.map((h) => {
            const w = holder.media[h];
            const o = (w && w.__serde_tag === 'object' && w.__serde_val) ? (S.un(w) || {}) : (w || {});
            return String((o && o.origin) || '(none)');
          }),
          willClear: !!(old && old !== nh && holder && holder.media),
        } });
      } catch (e) {}
      /* ★ NAV_CLEAR_SAME_HOST（2026-10-11 实测修复）：原来只在**跨站**（host 变化）时清理 ——
         实测「同站内页切换」（本地站 `/page?n=2` → `/one?v=clip1.mp4`、bilibili 详情页 → 另一个详情页）
         的 host 不变 → 旧页的 sniff 条目**永远留在池里** → 面板继续显示旧页的媒体。
         用户报的「切换其它视频抓不到 / 列表条数不涨」就是它（实测池里 2 条全是旧页的 sniff，
         新页媒体进不来）。判据改为**按完整 URL 变化**：同站换页也清 sniff。 */
      const _oldUrl = (state.tabUrl && state.tabUrl[tabId]) || '';
      const _sameHostNav = (old === nh) && !!_oldUrl && _oldUrl !== d.url;
      if ((old && old !== nh) || _sameHostNav) {
        /* ★ NAV_CLEAR（P0′，S2）：跨站导航时
             ① origin==='sniff' 的条目**直接删**（上游 ext-ytt 同款：避免把上一站的媒体带到下一站）；
             ② 其余条目（规则/注入，origin 为 rule/inject 或旧数据）**保留**并补 site_host=旧站，
                面板按 site_host 过滤 → 切回原站自动恢复。 */
        let n = 0, cleared = 0;
        for (const h of Object.keys(holder.media)) {
          const w = holder.media[h];
          const o = (w && w.__serde_tag === 'object' && w.__serde_val) ? (S.un(w) || {}) : (w || {});
          if (o && o.origin === 'sniff') { delete holder.media[h]; cleared++; continue; }
          if (w && w.__serde_tag === 'object' && w.__serde_val && !w.__serde_val.site_host) {
            w.__serde_val.site_host = S.some(S.p(old));
            n++;
          }
        }
        if (n || cleared) {
          /* ★ NAV_CLEAR_PERSIST（2026-10-11 实测修复）：这里原来只调 `saveStateSoon()`（**防抖**保存）——
             实测 `cf_nav_dbg2` 显示内存清理成功（`cleared:1, poolAfterClear:2`），但 storage 里
             sniff 条目仍在（池 4 条）→ 删除**没落盘**（防抖窗口内被后续写入盖掉）。
             跨站导航是低频事件，改为**立即保存**；失败再退回防抖。 */
          try { saveState(true); } catch (e) { saveStateSoon(); }
          diag('siteScope', 'tab=' + tabId + ' ' + old + '→' + nh + ' 清嗅探 ' + cleared + ' 条 / 补标存量 ' + n + ' 条');
        }
        /* ★ NAV_DBG2（2026-10-11）：把清理结果也落进 storage —— 用来判定
           「onCommitted 已触发、willClear=true，但池里 sniff 条目仍在」到底是
           ① `cleared=0`（条件/解包没命中）还是 ② `cleared>0` 但没反映到 storage（写入路径问题）。 */
        try { chrome.storage.session.set({ ['cf_nav_dbg2_' + tabId]: { at: Date.now(), tabId, old, nh, cleared, backfilled: n, poolAfterClear: Object.keys(holder.media).length, stateLoaded: !!stateLoaded, holderIsSame: (holder === (state.discovered || {})[tabId]) } }); } catch (e) {}
      }
      state.tabUrl[tabId] = d.url;   /* NAV_SAME_HOST：记住完整 URL，供下一次同站换页判定 */
      state.tabHost[tabId] = nh;
      /* TABHOST_PERSIST：回写一份到 storage.session，SW 休眠重启后还能拿到"上一个 host" */
      try { chrome.storage.session.set({ cf_tab_host: state.tabHost }); } catch (e) {}
    } catch (e) {}
  });
} catch (e) { /* 无 webNavigation 权限时静默降级（面板仍会保留未知归属条目） */ }
try {
  chrome.tabs.onRemoved.addListener((tid) => { try { delete state.tabHost[String(tid)]; } catch (e) {} });
} catch (e) {}

function ingestMedia(data, sender) {
  /* INGEST_TRACE：injected 脚本（含上游 facebook.js / tiktok.js 等）的上报在这里落地。
     原来全程用 dbg 记日志 —— 而 dbg 只写 console、不进 cf_sw_log，
     于是「脚本没跑」和「跑了但被丢弃」根本分不出来。改用 diag。 */
  const INGEST_TRACE_MARK = 'INGEST_TRACE';
  diag('onMediaIn', 'chan-msg type=' + ((data && data.media && (S.un(data.media) || {}).type) || '?'));
  /* 数据形状（实测自 injected/clipforge-generic-hls.js）：
       { name:'on_media', data:{ tab_id, media:{ hash, type, playlist, title, ... } } }
     ★ 关键：两个来源用的 channel **不一样**
        · injected/clipforge-generic-hls.js 用 channel: 1
        · 上游 injected/*.js 用 channel: 0
       所以两边都要接。tab_id 常是占位值（'NONE'），要回退到 sender.tab.id。
     media 是 **serde 包装过的原始对象** —— 原样存回，UI 会自己 unpack；
     解掉再包回去容易丢字段。 */
  const tabId = String(
    (data && data.tab_id && data.tab_id !== 'NONE' ? data.tab_id : '')
    || (sender && sender.tab && sender.tab.id) || ''
  );
  const media = data && data.media;
  if (!tabId || !media) { diag('onMediaDrop', INGEST_TRACE_MARK + ' 缺 tab/media tabId=' + tabId); return; }
  const plain = S.un(media);
  const hash = plain && plain.hash;
  if (!hash) { diag('onMediaDrop', INGEST_TRACE_MARK + ' 缺 hash type=' + (plain && plain.type)); return; }
  if (!state.discovered[tabId]) state.discovered[tabId] = { media: {}, meta: {} };
  /* ★ NO_EMPTY_DOWNGRADE（2026-10-10 实测，Facebook 滚动抓新视频）：
     同一 URL 的 on_media 有两个来源会**同 hash 互写**：
       · generic-hls 的 handleMpd 只报空 playlist（解析留给下载端）；
       · injected/facebook-api-index.js 抓 MPD 响应体解析出**多档**再报。
     整体覆盖（下面那行）+ 两边异步竞争 → 后到的空 playlist 会把多档行冲成空壳
     （race，时好时坏）。不变式：同 hash 时「空覆盖非空」一律拒绝，反向允许。 */
  const _exist = state.discovered[tabId].media[hash];
  if (_exist) {
    try {
      const _ep = (S.un(_exist) || {}).playlist || [];
      const _ip = (plain.playlist) || [];
      if (_ep.length && !_ip.length) {
        diag('onMediaOk', 'tab=' + tabId + ' hash=' + String(hash).slice(0, 22) + ' 保留多档（拒绝空 playlist 覆盖）');
        return;
      }
    } catch (e) { /* 解包失败按原样覆盖，不拦 */ }
  }
  state.discovered[tabId].media[hash] = media;   // 原样保存
  /* ★ SITE_SCOPE_INGEST：给条目打上**入库那一刻页面 host**。
     为什么不改 plain 再重包：`media` 是 serde 包装的原始对象（上游脚本特有的字段也靠它原样保留），
     解包重包会按白名单重建、丢字段。这里只在包装体里**插入一个键**，别的字段一个不动。
     host 来源：sender.tab.url（内容脚本/注入脚本上报时都有）→ 退回 state.tabHost（webNavigation 维护）。 */
  try {
    const _host = hostOf((sender && sender.tab && sender.tab.url) || '') || state.tabHost[tabId] || '';
    if (_host && media && media.__serde_tag === 'object' && media.__serde_val && !media.__serde_val.site_host) {
      media.__serde_val.site_host = S.some(S.p(_host));
    }
    /* 注入/规则上报（on_media，channel 0/1）→ origin='inject'：跨站导航时**保留**，
       靠 site_host 过滤显示；它们代表"这个站的哪个视频有哪些档位"，切回原站要能立刻恢复。 */
    if (media && media.__serde_tag === 'object' && media.__serde_val && !media.__serde_val.origin) {
      media.__serde_val.origin = S.some(S.p('inject'));
    }
  } catch (e) {}
  saveStateSoon();
  diag('onMediaOk', 'tab=' + tabId + ' hash=' + String(hash).slice(0, 22)
    + ' type=' + (plain.type || '?') + ' entries=' + ((plain.playlist && plain.playlist.length) || 0));
}


/* ───────────────────── UI 指令处理（channel 1） ─────────────────────
   语义逐条对齐旧实现（extract-retry.mjs 逆向所得），字段名取自 UI 实际发送的载荷。 */
function findMedia(tabId, hash) {
  const h = state.discovered[String(tabId)];
  return h && h.media ? h.media[hash] : null;
}
function handleUiMessage(name, data, sender) {
  const d = data || {};
  switch (name) {
    /* 从「已下载」里移除，并删掉磁盘上的文件（旧实现：removeFile + erase） */
    case 'rm_download': {
      const bid = d.browser_download_id;
      for (const [k, v] of Object.entries(state.downloaded)) {
        if (v && v.browser_download_id === bid) delete state.downloaded[k];
      }
      if (bid != null) {
        chrome.downloads.removeFile(bid, () => { void chrome.runtime.lastError; });
        chrome.downloads.erase({ id: bid }, () => { void chrome.runtime.lastError; });
      }
      saveState(true);
      dbg('rm_download ' + bid);
      return;
    }

    /* 忽略某个媒体：直接从 discovered 里删掉 */
    case 'dismiss_media': {
      const h = state.discovered[String(d.tab_id)];
      if (h && h.media && h.media[d.media_hash]) {
        delete h.media[d.media_hash];
        saveState(true);
      }
      dbg('dismiss_media ' + d.media_hash);
      return;
    }

    /* 关掉升级横幅（旧实现会把 advertize 置 false） */
    case 'dismiss_banner':
      state.advertize_premium = { advertize: false, blocked: false };
      saveState(true);
      return;

    case 'rm_notification':
      if (d.notification_id && state.notifications[d.notification_id]) {
        delete state.notifications[d.notification_id];
        saveState(true);
      }
      return;

    case 'rm_notifications_all':
      state.notifications = {};
      saveState(true);
      return;

    /* 记住「默认动作」：download_audio 按 hostname 存，其它存全局 */
    case 'set_default_action': {
      const host = String(d.hostname || '');
      persistent.default_action = d.action || null;
      if (host) {
        persistent.default_action_per_hostname = persistent.default_action_per_hostname || {};
        if (d.action === 'download_audio') persistent.default_action_per_hostname[host] = d.action;
        else delete persistent.default_action_per_hostname[host];
      }
      savePersistent();
      dbg('set_default_action ' + d.action + ' @' + host);
      return;
    }

    /* 记住用户选的档位（playlist_index），下次同媒体默认选它 */
    case 'update_media_preferred_entry': {
      const tabId = curTab.tabId != null ? String(curTab.tabId) : '';
      const m = (d.tab_id != null ? findMedia(d.tab_id, d.media_hash) : null) || findMedia(tabId, d.media_hash);
      if (m) {
        const raw = m.__serde_tag ? S.un(m) : m;
        raw.preferred_entry = d.playlist_index;
        // 原样写回 serde 形态（用 serdeMedia 重新编码，保持 UI 能解）
        const holder = state.discovered[String(d.tab_id != null ? d.tab_id : tabId)];
        if (holder) { holder.media[d.media_hash] = serdeMedia(raw); saveState(true); }
      }
      dbg('update_media_preferred_entry idx=' + d.playlist_index);
      return;
    }

    /* 换一个新 hash 重新登记该媒体，让用户能重下（绕开 hash 去重） */
    case 'retry_download': {
      const tabId = String(d.tab_id != null ? d.tab_id : (curTab.tabId != null ? curTab.tabId : ''));
      const holder = state.discovered[tabId];
      const old = holder && holder.media ? holder.media[d.media_hash] : null;
      if (old) {
        const raw = old.__serde_tag ? S.un(old) : old;
        const newHash = 'media_hash_' + numericHash(String(d.media_hash) + Date.now());
        const fresh = Object.assign({}, raw, { hash: newHash, cache: 'reload', discovery_timestamp_ms: Date.now() });
        holder.media[newHash] = serdeMedia(fresh);
        delete holder.media[d.media_hash];
        delete state.notifications['notification_' + d.media_hash];
        saveState(true);
        diag('retry', '新 hash ' + newHash.slice(-10));
      } else {
        diag('retry', '找不到媒体 ' + String(d.media_hash).slice(0, 24));
      }
      return;
    }

    /* 暂停：通知 worker 中止，记一个 paused 标记（UI 显示「可继续」） */
    case 'pause_download': {
      const id = d.download_id;
      if (id) {
        toWorker('pause_download', { download_id: id });
        const t = state.downloading[id];
        if (t) { t.status = 'paused'; saveState(true); }
      }
      return;
    }

    /* 预览图：完整实现需要在 SW 侧构造下载参数并跑 *_video_preview 策略。
       当前先按旧实现的**同一个降级分支**回 on_no_preview（http_playlist 且无 byte ranges 时，
       旧实现也是直接回 on_no_preview），保证 UI 不会一直转圈。真实预览列为后续项。 */
    case 'request_preview': {
      const m = findMedia(d.tab_id, d.media_hash);
      const raw = m && m.__serde_tag ? S.un(m) : m;
      if (!raw || (raw.type === 'http_playlist' && !raw.supports_byte_ranges)) {
        send(CH.TO_CONTENT, 'on_no_preview', { media_hash: d.media_hash });
      } else {
        send(CH.TO_CONTENT, 'on_no_preview', { media_hash: d.media_hash });
        diag('preview', '预览暂未实现，已回 on_no_preview');
      }
      return;
    }

    default:
      diag('unhandled:' + name, JSON.stringify(d).slice(0, 120));
  }
}

/* 持久化设置（set_default_action 等要用；放 storage.local，跨会话保留） */
const persistent = { default_action: null, default_action_per_hostname: {} };
let persistTimer = 0;
function savePersistent() {
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = 0;
    try { await chrome.storage.local.set({ cf_persistent: persistent }); } catch (e) {}
  }, 400);
}
async function loadPersistent() {
  try {
    const o = await chrome.storage.local.get('cf_persistent');
    if (o && o.cf_persistent) Object.assign(persistent, o.cf_persistent);
  } catch (e) {}
}


/** 代注入脚本发请求。失败必须回 failed，否则页面侧会一直等（vk.js 是 Promise 包着的）。 */
async function doFetchFromService(data, sender) {
  const d = data || {};
  const uid = d.uid;
  const tabId = sender && sender.tab ? sender.tab.id : null;
  const reply = (msg, payload) => {
    if (tabId == null) { diag('fetchSvc', '无 tabId，无法回包'); return; }
    // 注入脚本在页面里，用 tabs.sendMessage 走 channel 7
    try { chrome.tabs.sendMessage(tabId, { msg: { name: msg, data: payload || {} }, channel: CH.TO_INJECTED }); }
    catch (e) { diag('fetchSvc', '回包失败 ' + e); }
  };
  if (!uid || !d.url) { reply('on_fetch_from_service_failed', { uid: uid || '' }); return; }
  try {
    const method = String(d.method || 'GET').toUpperCase();
    const headers = new Headers(d.fetch_headers || {});
    let body;
    if (d.body_params && method !== 'GET') {
      body = new URLSearchParams(d.body_params).toString();
      if (!headers.get('Content-Type')) headers.set('Content-Type', 'application/x-www-form-urlencoded');
    }
    const r = await fetch(d.url, { method, headers, body, credentials: 'include', cache: 'no-store' });
    if (!r.ok) { diag('fetchSvc', 'HTTP ' + r.status + ' ← ' + String(d.url).slice(0, 60)); reply('on_fetch_from_service_failed', { uid }); return; }
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    if (json == null) { reply('on_fetch_from_service_failed', { uid }); return; }
    reply('on_fetch_from_service', { uid, json });
    diag('fetchSvc', 'ok ' + String(d.url).slice(0, 50));
  } catch (e) {
    diag('fetchSvc', '异常 ' + String((e && e.message) || e).slice(0, 100));
    reply('on_fetch_from_service_failed', { uid });
  }
}

function onMessage(d, sender, sendResponse) {   /* ASYNC_REPLY_DO_DOWNLOAD：do_download 现在要回包（见下） */
  if (!d || !d.msg || typeof d.channel !== 'number') return;
  const { channel, msg } = d;
  const name = msg.name;
  const data = msg.data;

  /* ── 来自 worker（ch3）── */
    /* ── qjs / qjs_result：QuickJS 执行 shim（injected/youtube.js 用） ──
     调用方：ne.shim.eval = (t) => { post({name:'qjs',data:{uid,code}});
                                     new Promise(res => on('qjs_result', ...)) }
     我们没有 QuickJS 运行时（旧 SW 靠一个独立的 QuickJS wasm 运行时，本版已随旧 SW 一并移除），
     所以**必须**回一条 qjs_result —— 否则那个 Promise 永远 pending，调用方卡死。
     回 error 让调用方走自己的 catch 分支（可预期的失败 > 静默挂起）。 */
  if (name === 'qjs') {
    const uid = (data && data.uid) || null;
    diag('qjs', '收到 qjs 请求 uid=' + uid + '（无 QuickJS 运行时，回 error）');
    /* 回复通道必须是 ToInjected —— injected/youtube.js 的 tS() 监听的就是它。
       （上一版这里写了个不存在的 postToChannel，包在 try/catch 里不报错但等于没回，
         调用方的 Promise 照样永久 pending。） */
    try {
      send(CH.TO_INJECTED, 'qjs_result', JSON.stringify({
        uid, error: 'qjs runtime not available in this build',
      }));
    } catch (e) { dbg('qjs_result 回复失败: ' + e); }
    return;
  }

  /* ── 旧版付费插件激活：旧 SW 内部流程，无外部发送方 ──
     保留同名处理，避免将来有旧页面发过来时落进 default 无响应。 */
  if (name === 'on_activate_addon_success' || name === 'on_activate_addon_failure') {
    diag('addon', name + '（旧版激活流程，本 fork 不使用）');
    return;
  }

  /* ── 预览可用：旧 SW 在预览就绪时发给自己；我们走 on_no_preview 那条 ── */
  if (name === 'on_preview_available') {
    diag('preview', 'on_preview_available（预览功能未实现）');
    return;
  }

  if (channel === CH.FROM_WORKER) {
    workerReadyAt = Date.now();
    if (name === 'is_ready_success') { for (const f of pendingReady.splice(0)) f(); return; }

    if (name === 'download_progress') {
      const id = data && data.download_id;
      const task = id && state.downloading[id];
      if (task) {
        const p = (data && data.progress) || {};
        task.status = p.status || task.status;
        if (p.percent && p.percent.is_known) task.percent = p.percent.value;
        /* ★ PROGRESS_MONOTONIC：已下载字节**只许前进**。
           实测（用户报「音频下完冲到 100% 再回弹，视频又从 0% 重来」，
           逐帧探针复现序列 0→1→39→58→84→【回弹】→1→2→3→4…）：
           worker 在合并阶段 post 过 `progress:{status:'finalizing'}`（不带计数），
           随后重新走 Tracker.add_bytes 的 queuing 分支时用**新的小值**覆盖计数；
           这里原来无条件接受 → 面板进度直接掉回 1%。
           进度回退对用户就是 bug，取历史最大值即可（同一 download_id 内单调）。 */
        if (typeof p.fetched_bytes_count === 'number') {
          const _prev = Number(task.fetched_bytes_count) || 0;
          task.fetched_bytes_count = Math.max(_prev, p.fetched_bytes_count);
        }
        if (typeof p.output_duration_s === 'number') task.output_duration_s = p.output_duration_s;
        saveStateSoon();
      }
      return;
    }

    if (name === 'download_result') {
      const id = data && data.download_id;
      const w = id && inflight.get(id);
      if (w) { inflight.delete(id); w.resolve(data); }
      return;
    }

    if (name === 'download_error') {
      const id = data && data.download_id;
      if (!id) { diag('errNoId', String((data && data.error) || '').slice(0, 120)); return; }
      const w = inflight.get(id);
      if (!w) { diag('errUntracked', String((data && data.error) || '').slice(0, 100)); return; }
      /* ★ 不立刻判失败 —— 实测 worker 会**先发一条假 error 再发 result**：
           它内部重试路径上的 createSyncAccessHandle 冲突会走 catch 分支发 download_error，
           但下载本身照样完成（旧实现只在 ru() 返回前监听，这条假 error 恰好被它放过了）。
           这里给 4 秒宽限：期间若 download_result 到了，inflight 已被清掉，宽限回调自然失效；
           只有真的没有结果才判失败。 */
      const errText = typeof data.error === 'string' ? data.error : JSON.stringify(data.error || {}).slice(0, 300);
      diag('softErr', errText.slice(0, 150));   /* 必须打序列化后的：String(对象)='[object Object]' 查不了案 */
      setTimeout(() => {
        if (inflight.get(id) === w) { inflight.delete(id); w.reject(new Error(errText)); }
      }, 4000);
      return;
    }

    // cf_strategy / cf_shape / cf_worker_err 是诊断消息，只记日志
    /* worker 的诊断消息必须**落盘**，不能只 dbg —— SW 的 console 抓不到，
       排查 worker 侧问题时只能靠这里（实测踩过：worker 报错但完全看不见）。 */
    if (name && name.startsWith('cf_')) {
      /* DIAG_BY_KIND：worker 侧的 diag2() 把**所有**诊断都用同一个消息名
         `cf_worker_err` 发出来，而这里按消息名存 → 每条互相覆盖。
         实测后果：prefetchTiming（fetch/write 时间分布）被后面的 ffmpegMs 冲掉，
         导致「YouTube 为什么慢」完全查不了 —— 分不清瓶颈在网络还是写盘。
         现在**额外**按 data.kind 存一份（前缀 w:），旧键保持不动，不破坏既有读取方。 */
      diag(name, JSON.stringify(data || null).slice(0, 300));
      if (data && typeof data === 'object' && data.kind) {
        diag('w:' + data.kind, String(data.msg === undefined ? '' : data.msg).slice(0, 300));
      }
      return;
    }
    return;
  }

  /* ── 来自 UI / 内容脚本（ch1）── */
  if (channel === CH.FROM_CONTENT) {
    // ★ 媒体发现也走这条（clipforge-generic-hls.js 用的是 channel:1）

  if (name === 'on_media') { ingestMedia(data, sender); return; }

    if (name === 'do_download') {
      const raw = (data && data.download_args) || null;
      const a = plainArgs(raw);
      // ★ 诊断：把原始与解包后的键都落盘。SW 的 console 抓不到，只能这么查。
      diag('argsRawKeys', raw ? JSON.stringify(Object.keys(raw)).slice(0, 220) : '(null)');
      diag('argsRawTag', raw && raw.__serde_tag ? String(raw.__serde_tag) : '(无 tag)');
      diag('argsOutKeys', JSON.stringify(Object.keys(a)).slice(0, 220));
      diag('argsSample', JSON.stringify({ strategy: a.strategy, url: String(a.url || '').slice(0, 50), id: a.download_id }).slice(0, 220));
      // ★ 必须 catch：startDownload 是 async，不接住的话异常会被静默吞掉，
      //   现象就是「条目停在 queuing、0 字节、没有任何报错」（实测踩到）。
      /* ★ ASYNC_REPLY_DO_DOWNLOAD（2026-10-13，修「点下载后行回到 ↓ Download、用户以为没反应」）：
         原来这里只 diag、不回包，监听器也写死 return false → 面板永远拿不到 download_id，
         无法跟踪"已派发、但 chrome.downloads 还没登记"的合并型下载（音视频两条轨 + mkv，
         实测 405MB 的 2160p 要几十分钟），只能靠 2.5s 解冻兜底把按钮改回空闲 → 用户看不到进展。
         现在把 download_id 回给面板（sendResponse 由 onMessage 第 3 参传入，
         监听器对该消息 return true 以保持通道）。 */
      let _replied = false;
      const replyOnce = (value) => {
        if (_replied) return;
        _replied = true;
        try { sendResponse(value); } catch (e) {}
      };
      startDownload(a, data && data.media, data && data.meta, raw, (acceptedId) => {
        diag('doDownloadAccepted', String(acceptedId || ''));
        replyOnce({ ok: true, download_id: String(acceptedId || '') });
      })
        .then((id) => {
          diag('doDownloadOk', id);
          replyOnce({ ok: true, download_id: String(id || '') });
        })
        .catch((e) => {
          diag('doDownloadFail', String((e && e.stack) || e).slice(0, 400));
          dbg('startDownload 抛错: ' + e);
          replyOnce({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
        });
      return;
    }
    if (name === 'page_feed') {
      /* ★ FEED_IN_TRACE（2026-10-13，排查「13 条 page_feed 不知谁发的」）：
         记录每次调用的来源。sender.url 是**内容脚本所在页面**的 URL；
         面板发的则是 chrome-extension://…/sidebar.html → 一眼分清。
         结果写 storage.session（面板可直接读）。 */
      try {
        const _d = (data && data.items) || [];
        const _rec = { t: Date.now(), n: _d.length, site: String((data && data.site) || ''), tabId: data && data.tabId,
          senderUrl: String((sender && sender.url) || '').slice(0, 90), origin: String((sender && sender.origin) || ''),
          tab: sender && sender.tab ? sender.tab.id : null, first: _d[0] ? String(_d[0].id || '').slice(0, 30) : '' };
        chrome.storage.session.get('cf_feed_in').then((o) => {
          const arr = (o && Array.isArray(o.cf_feed_in)) ? o.cf_feed_in : [];
          arr.push(_rec);
          if (arr.length > 40) arr.shift();
          chrome.storage.session.set({ cf_feed_in: arr }).catch(() => {});
        }).catch(() => {});
      } catch (e) {}
      /* ★ TIKTOK_FEED：页面侧把 feed 条目发来（首页/列表页 URL 里没有 video id，
         规则取不到；数据在 /api/…/item_list/ 的 JSON 里，由注入脚本累积）。
         这里按**普通媒体**入库 → UI 复用现有行渲染（一行一个视频，可下拉选档位）。 */
      try {
        const d = data || {};
        const tabId = (d.tabId != null) ? d.tabId : (sender && sender.tab && sender.tab.id);
        const items = Array.isArray(d.items) ? d.items : [];
        if (tabId != null && items.length) {
          if (!state.discovered[tabId]) state.discovered[tabId] = { media: {}, ts: Date.now() };
          const bucket = state.discovered[tabId];
          let n = 0;
          let sentHeaders = null;
          try {
            if (d.pageUrl) { const o = new URL(d.pageUrl); sentHeaders = toSentHeaders([['Referer', o.href], ['Origin', o.origin]]); }
          } catch (e) {}
          for (const it of items) {
            const tiers = (Array.isArray(it.tiers) ? it.tiers : []).filter((t) => t && t.url);
            if (!tiers.length) continue;
            const m = buildMedia({ tabId, url: tiers[0].url, mime: 'video/mp4', size: 0, headers: null, ranges: false, filename: '', type: 'page_feed' });
            m.hash = 'media_hash_feed_' + numericHash(String(it.id || it.title || tiers[0].url));
            m.title = it.title || null;
            m.thumbnail_url = it.thumb || null;
            m.duration = Number(it.duration) > 0 ? Number(it.duration) : 'unknown';
            m.sent_headers = sentHeaders;
            /* ★ SITE_SCOPE（P0′）：page_feed 是**规则/页面侧**发来的条目（TikTok feed 等），
               带 pageUrl → 直接取它的 host；origin='rule' 表示"导航后保留"（用户要求切回原站能恢复）。 */
            try {
              m.site_host = hostOf(d.pageUrl) || hostOf((state.tabHost && state.tabHost[String(tabId)]) || '') || '';
              m.origin = 'rule';
            } catch (e) {}
            m.playlist = tiers.map((t) => ({
            av: { audio: t.audio || false, video: t.url },
              /* ★ 条目级字段也要给：UI 的 dropEmptyShells→usable() 检查的是 p.video / p.audio，
                 只给 av.video 会被当成"空壳"过滤掉（实测 mediaLen=3 却 listLen=0）。 */
              video: t.url,
              audio: t.audio || '',
              demuxer: 'mp4',
              /* ★ QUALITY_SIZE_SHAPE（2026-10-10 实测修复，用户报「TikTok 不能获取画质」）：
                 playlist 条目过序列化 schema（本文件 L157 白名单 {av, demuxer, quality:{bitrate,size}, size?}）
                 时**条目级 h / alts 会被丢弃**（probe-tt-quality.mjs 实测 keys=[av,demuxer,quality]），
                 而 quality.size 原来塞的是估算字节数 → 面板 readMedia 读 quality.size.height 得 undefined、
                 qualityLabel 拿不到 p.h → 档位退化成 High/Medium/Low、多档同名被并成一档（下拉只剩 1 档）。
                 改为与 buildMedia L181 同形：分辨率进 quality.size.{height,width}，
                 字节数放顶层 size（readMedia 的 contentLength 正是读它）。 */
              quality: {
                bitrate: Number(t.bw) || null,
                audio_bitrate: Number(t.audioBw) || null,
                size: t.h ? { height: Number(t.h), width: Number(t.w) || null } : null,
              },
              /* ★ 这里**故意不写**顶层 size：readMedia 会把它当 contentLength 下发成
                 download_args.content_length（worker lt() 的并行分片上界），
                 而 t.size 只是 bw/8×时长的**估算值**，当真实长度用有截断风险；
                 大小显示走 qualitySize(p,m) 的 bw×dur 估算路径即可。 */
            }));
            /* ★ FEED_FIRST_SEEN：已存在时**保留首次发现时间**（URL 仍用新的刷新），
               否则每轮重建都把时间戳刷成同一时刻 → 「最新在最上」永远排不出来。 */
            const _prev = bucket.media[m.hash];
            if (_prev && _prev.discovery_timestamp_ms) m.discovery_timestamp_ms = _prev.discovery_timestamp_ms;
            bucket.media[m.hash] = m;
            n++;
          }
          bucket.ts = Date.now();
          saveStateSoon(true);
          /* ★ FEED_PERSIST（用户：「滚动后只显示一条，旧的就没有了」）：
             feed 列表原来只活在 storage.session 的 SW 桶里 —— SW 休眠/重启或 session 配额触顶就丢。
             这里**双写**到 storage.local（按 id 去重，留最近 300 条），面板侧再做并集。 */
          (async () => {
            try {
              const key = 'cf_feed_' + tabId;
              const cur = (await chrome.storage.local.get(key))[key] || { items: [] };
              const byId = new Map((cur.items || []).map((x) => [String(x.id), x]));
              for (const it of items) if (it && it.id) byId.set(String(it.id), it);
              const arr = [...byId.values()].slice(-300);
              await chrome.storage.local.set({ [key]: { at: Date.now(), items: arr } });
            } catch (e) { dbg('feed 持久化失败: ' + e); }
          })();
          diag('pageFeed', n + ' 条 site=' + (d.site || ''));
        }
      } catch (e) { dbg('page_feed 失败: ' + e); }
      return;
    }
    if (name === 'abort_download') {
      const id = data && data.download_id;
      if (state.downloading[id]?.quota_ticket) { state.downloading[id].status = 'failed'; saveState(true); }
      if (id) refundQuota(state.downloading[id]?.quota_ticket);
      if (id) { toWorker('abort_download', { download_id: id }); dbg('已请求中止 ' + id); }
      return;
    }

    /* PAUSE_RELAY：pause_download 之前**没有分支**。面板一点暂停，
       消息就落到下面 handleUiMessage 的 default 被丢弃
       （sw-log.json 里能看到 unhandled:pause_download），
       worker 的 pausedSet.add() 永远不执行 → 断点根本没建立，「继续」自然无从谈起。
       worker 侧本来就是支持的：
         if (name === "abort_download" || name === "pause_download") { pausedSet.add(id); c.abort(); }
       这里只负责把消息接住转发过去。 */
    if (name === 'pause_download') {
      const id = data && data.download_id;
      if (!id) return;
      if (state.downloading[id]) { state.downloading[id].status = 'paused'; saveState(true); }
      toWorker('pause_download', { download_id: id });
      dbg('已请求暂停（可断点续传） ' + id);
      diag('pauseRelay', String(id).slice(0, 40));
      return;
    }
    /* content/clipforge-sw-wake.js 在每个页面 document_start 发的唤醒探针。
       它本身不做别的，只为让 SW 尽早启动 —— 否则 webRequest 监听器注册得太晚，
       页面里的媒体请求已经过去了（dailymotion 一直 0 found 就是这么来的）。 */
    if (name === 'cf_wake') { ensureBC(); ensureRuntimeListener(); installDiscovery(); installTabTracking(); return; }

    if (name === 'is_ready') { toWorker('is_ready', null); return; }
    if (name) handleUiMessage(name, data, sender);
    return;
  }

  if (channel === CH.FROM_INJECTED) {
    // 上游 injected/*.js 用 channel:0 上报媒体
    if (name === 'on_media') { ingestMedia(data, sender); return; }
    /* 注入脚本请 SW 代发请求（绕 CORS）。实测只有 injected/vk.js 用：
         { uid, url, method:'POST', fetch_headers:{Origin,Referer,...}, body_params:{...} }
       回 on_fetch_from_service {uid,json} 或 on_fetch_from_service_failed {uid}，
       走 channel 7 发回注入脚本。 */
    if (name === 'do_fetch_from_service') { doFetchFromService(data, sender); return; }

    /* 诊断：把收到但未处理的消息名落盘。
       排查 twitcasting/okru 这类「原生适配器识别不到」的问题时就靠它 ——
       要么适配器没上报，要么报了但我没接（例如它请求配置而 SW 没回）。 */
    if (name) diag('unhandled:' + name, JSON.stringify(data || null).slice(0, 120));
    return;
  }
}

/* ───────────────────────── 生命周期 ───────────────────────── */
chrome.runtime.onInstalled.addListener(async () => {
  dbg('onInstalled');
  await loadState();
  // 不要在这里打开 welcome/介绍页（用户明确要求删掉）
});

chrome.runtime.onStartup && chrome.runtime.onStartup.addListener(async () => { await loadState(); });

ensureBC();
ensureRuntimeListener();
installDiscovery();          // ★ 之前漏了这一句 —— 定义写了但没调用，所以发现不了任何媒体
installTabTracking();        // ★ current_win_tab，UI 靠它定位当前标签页
loadPersistent();
loadState().then(() => {
  refundQuota();
  for (const task of Object.values(state.downloading)) {
    if (task.status === 'failed' && task.quota_ticket) refundQuota(task.quota_ticket);
  }
  dbg('ClipForge SW v2 已启动');
  refreshCurrentTab();
  saveState(true);
});

// 兜底：SW 被唤醒时也把通道与状态准备好
self.addEventListener && self.addEventListener('activate', () => {
  ensureBC(); ensureRuntimeListener(); installDiscovery(); installTabTracking(); loadState();
});
