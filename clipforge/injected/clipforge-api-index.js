/* ============================================================================
   [ClipForge] 通用「接口累积索引」注入器（MAIN world，document_start）

   ── 为什么需要它（P2：hook 数据化，2026-10-11）──────────────────────────
   用户要求「所有改动，包括代码级的改动都要可以远程发版」「最极致的做到能远程发版」。
   原来每个站点一份硬编码注入器（tiktok-api-index.js / douyin-api-index.js）：
     · 拦哪个接口（/api/related/item_list/、/aweme/v1|v2/web/…）写死在 JS 里；
     · 列表字段名（itemList / aweme_list）、id 字段名（id / aweme_id）也写死。
   站点换接口名或改字段名 → 必须改代码 + 发版。
   本文件把它们变成**一份通用注入器**：拦什么、从哪取列表、按哪个字段当 id，
   全部来自规则 JSON 的 `params.hook`（远程下发）→ 改站点 = 改数据 = 不发版。

   ── 配置形状（规则 params.hook）────────────────────────────────────────
     hook: {
       url: '/aweme/v1|v2/web/.*',        // 只处理匹配的请求（远程可改）
       listPaths: ['aweme_list','preload_awemes','aweme_detail','data.aweme_list'],
       idField: 'aweme_id',
       global: '__cfDYIndex',             // 累积到 window[global]（id → item）
       max: 500,
       needle: '"aweme_id"',              // 便宜预筛（可选）
       minLen: 200,                       // 响应体最小长度（可选）
       seed: { elementId: '__UNIVERSAL_DATA_FOR_REHYDRATION__',
               scopePath: '__DEFAULT_SCOPE__' }   // SSR 首屏种子（可选）
     }

   ── 配置怎么到 MAIN world ──────────────────────────────────────────────
   MAIN world **没有 chrome.\***，拿不到规则；ISOLATED 侧（injected/clipforge-site-rules.js，
   `<all_urls>`）有。两者之间唯一可靠的通道是 **window.postMessage**
   （inline `<script>` 注入会被页面 CSP 拦）。ISOLATED 侧解析出本页规则的 hook 后 post 过来。

   ── 配置到达前的竞态（必须处理）────────────────────────────────────────
   ISOLATED 侧要等规则（storage/网络）才能 post，而页面自己的 feed 请求更早 → 会漏。
   所以：**先装钩子、配置未到时把"看起来像列表接口"的响应有界缓存**（12 条 / 300KB），
   配置一到就回放这批响应。这样首屏条目不会丢。

   ── 与旧实现的关系 ────────────────────────────────────────────────────
   抖音与 TikTok 都已切到本文件（manifest 里替换掉 douyin-api-index.js / tiktok-api-index.js，两个旧文件已删除）；
   行为等价后再迁。旧文件保留在仓库里以便回滚对照。
   ========================================================================== */
(() => {
  if (window.__cfHookInstalled) return;      // 防重复注入
  window.__cfHookInstalled = true;

  const CFG = { id: '', hook: null };
  const BUF = [];                            // 配置到达前的候选响应（有界）
  const BUF_MAX = 12;
  const BUF_BYTES = 300 * 1024;
  let bufBytes = 0;
  /* 配置未到时的**通用**候选判据（不含站点名：全是通用词） */
  const CAND = /(\/api\/|item_list|item\/detail|aweme|explore|related|feed|graphql|\/v1\/|\/v2\/)/i;

  const pickPath = (o, p) => {
    try {
      const s = String(p || '');
      if (!s) return o;
      return s.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
    } catch (e) { return undefined; }
  };
  const getIdx = (name) => {
    if (!name) return null;
    try {
      if (!window[name] || typeof window[name] !== 'object') {
        window[name] = Object.create(null);
        window[name + 'At'] = 0;
        window[name + 'Seen'] = 0;
      }
      return window[name];
    } catch (e) { return null; }
  };
  const prune = (idx, max) => {
    const ks = Object.keys(idx);
    if (ks.length <= max) return;
    for (const k of ks.slice(0, ks.length - max)) delete idx[k];
  };
  const bump = (idxName, n) => {
    try {
      window[idxName + 'Seen'] = (window[idxName + 'Seen'] | 0) + n;
      window[idxName + 'At'] = Date.now();
    } catch (e) {}
  };

  /* 按配置从一段响应文本里捞条目并累积索引 */
  const addText = (text) => {
    const h = CFG.hook;
    if (!h || !text || typeof text !== 'string') return;
    if (h.minLen && text.length < Number(h.minLen)) return;
    if (text.length < 40) return;
    try {
      if (h.needle && text.indexOf(h.needle) < 0) return;
      const j = JSON.parse(text);
      const idx = getIdx(h.global);
      if (!idx) return;
      const list = [];
      for (const lp of (h.listPaths || [])) {
        const node = pickPath(j, lp);
        if (Array.isArray(node)) { for (const x of node) if (x && typeof x === 'object') list.push(x); }
        else if (node && typeof node === 'object') list.push(node);
      }
      /* ★ deepFind（2026-10-12，为 X/Twitter）：推文深度嵌套且每类接口层级不同 →
         按 deepRequire 标记做**有界**深度优先搜索（深度 ≤14、节点 ≤20000，避免卡住热路径）。 */
      if (h.deepFind) {
        const idf0 = h.idField || 'id';
        const req = h.deepRequire || '';
        let seen = 0;
        const walk = (node, depth) => {
          if (!node || typeof node !== 'object' || depth > 14 || seen > 20000) return;
          seen++;
          if (!Array.isArray(node)) {
            const hasId = pickPath(node, idf0) != null;
            const hasReq = !req || pickPath(node, req) != null;
            if (hasId && hasReq) list.push(node);
          }
          const keys = Array.isArray(node) ? node.map((_, i) => i) : Object.keys(node);
          for (const k of keys) { try { walk(node[k], depth + 1); } catch (e) {} }
        };
        walk(j, 0);
      }
      const idf = h.idField || 'id';
      let n = 0;
      for (const it of list) {
        const id = String(pickPath(it, idf) || '');
        if (!id) continue;
        idx[id] = it;                          // 累积（同 id 用最新覆盖）
        n++;
      }
      if (n) { bump(h.global, n); prune(idx, Number(h.max) || 500); }
    } catch (e) {}
  };

  /* SSR 首屏种子（配置可选） */
  const seed = () => {
    const h = CFG.hook;
    if (!h || !h.seed) return;
    try {
      const el = document.getElementById(h.seed.elementId);
      if (!el || !el.textContent) return;
      const j = JSON.parse(el.textContent);
      const idx = getIdx(h.global);
      if (!idx) return;
      const scope = pickPath(j, h.seed.scopePath) || j;
      const idf = h.idField || 'id';
      /* ★ seed.requireAny（item ①，2026-10-11）：只索引"像条目"的对象 ——
         TikTok 的 SSR JSON 里也有别的带 id 的对象，不加门槛会把无关对象塞进索引。
         数据里写 requireAny: ['video','itemInfo'] 即"至少含其中一个键才收"。 */
      const needAny = Array.isArray(h.seed.requireAny) ? h.seed.requireAny : null;
      const okItem = (it) => {
        if (!it || typeof it !== 'object') return false;
        if (!pickPath(it, idf)) return false;
        if (needAny && !needAny.some((k) => it[k] != null)) return false;
        return true;
      };
      let n = 0;
      const walk = (node, depth) => {
        if (depth > 5 || !node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          for (const it of node) { if (okItem(it)) { idx[String(pickPath(it, idf))] = it; n++; } }
          return;
        }
        for (const k of Object.keys(node)) walk(node[k], depth + 1);
      };
      walk(scope, 0);
      if (n) { bump(h.global, n); prune(idx, Number(h.max) || 500); }
    } catch (e) {}
  };

  /* 统一入口：配置到了就解析；没到就先缓存候选 */
  const feed = (url, text) => {
    if (CFG.hook) {
      try { if (CFG.hook.url && !new RegExp(CFG.hook.url).test(String(url || ''))) return; } catch (e) {}
      addText(text);
      return;
    }
    if (!CAND.test(String(url || ''))) return;
    if (BUF.length >= BUF_MAX || bufBytes + text.length > BUF_BYTES) return;
    BUF.push({ url: String(url || ''), text });
    bufBytes += text.length;
  };

  /* ① fetch */
  try {
    const of = window.fetch;
    if (typeof of === 'function') {
      window.fetch = function (...a) {
        const u = String((a[0] && a[0].url) || a[0] || '');
        const p = of.apply(this, a);
        if (p && typeof p.then === 'function') {
          p.then((res) => {
            try { if (res && typeof res.clone === 'function') res.clone().text().then((t) => feed(u, t)).catch(() => {}); } catch (e) {}
            return res;
          }).catch(() => {});
        }
        return p;
      };
    }
  } catch (e) {}

  /* ② XMLHttpRequest（含 responseType='json' 的坑：responseText 为空） */
  try {
    const oOpen = XMLHttpRequest.prototype.open;
    const oSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u, ...rest) {
      try { this.__cfU = String(u || ''); } catch (e) {}
      return oOpen.call(this, m, u, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...a) {
      try {
        const u = this.__cfU || '';
        this.addEventListener('load', () => {
          try {
            let t = '';
            if (this.responseType === '' || this.responseType === 'text') t = this.responseText;
            else if (this.responseType === 'json' && this.response) t = JSON.stringify(this.response);
            if (t) feed(u, t);
          } catch (e) {}
        });
      } catch (e) {}
      return oSend.apply(this, a);
    };
  } catch (e) {}

  /* ③ 配置入口：ISOLATED 侧 postMessage 递过来 → 回放缓冲 */
  try {
    window.addEventListener('message', (ev) => {
      try {
        const d = ev && ev.data;
        if (!d || !d.__cfHookCfg || !d.__cfHookCfg.hook) return;
        CFG.id = String(d.__cfHookCfg.id || '');
        CFG.hook = d.__cfHookCfg.hook;
        try { window.__cfHookSrc = 'data'; window.__cfHookCfgId = CFG.id; } catch (e) {}
        const b = BUF.splice(0, BUF.length);
        bufBytes = 0;
        let flushed = 0;
        for (const x of b) {
          try { if (!CFG.hook.url || new RegExp(CFG.hook.url).test(x.url)) { addText(x.text); flushed++; } } catch (e) {}
        }
        try { window.__cfHookFlushed = flushed; window.__cfHookBuf = b.length; } catch (e) {}
        seed();
      } catch (e) {}
    });
  } catch (e) {}

  /* ④ SSR 种子兜底（配置可能晚于 DOMContentLoaded 到达，故两处都试） */
  try {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => seed(), { once: true });
    else seed();
  } catch (e) {}
})();
