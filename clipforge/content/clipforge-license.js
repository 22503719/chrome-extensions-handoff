// ===== ClipForge 会员许可证（离线验签，无需后端）=====
// 移植来源：参考插件 ext-ytt/license.js（同一作者的 ext-ytt 版）
//   https://rules.facailo.xyz/ —— 规则与授权同源，所以两者能共用一套服务端。
//
// 设计要点（照搬原设计，别改）：
//   · 发码在服务端用**私钥**签名，扩展内只嵌**公钥**，公私钥分离。
//     私钥不在扩展里 → 拿到扩展也没法自己发码。
//   · 扩展端 WebCrypto ECDSA P-256/SHA-256 验签，**断网也能验**。
//   · 每次 status() 都重新验签（存的是码不是结论）→ 改系统时间、伪造 storage 都过不了。
//   · sync() 是 best-effort 的在线刷新：续费换新码、退款吊销都走它，
//     且**绝不影响已离线激活的状态**。
//
// 命名：YTTLicense → CF_License，ytt_license → cf_license，ytt_install_id → cf_install_id
(function () {
  'use strict';

  // ★ 公钥（JWK）。与参考插件同一把密钥 —— 这样同一个激活码在两个插件里通用。
  //   想换密钥：服务端 scripts/license.mjs issue 用新私钥发码，两边同时换 PUB。
  var PUB = { "key_ops": ["verify"], "ext": true, "kty": "EC",
    "x": "-0QqS4oqIrQzcQ3MSCLtVJnS7at3YFrHGSgs9O-_FYM",
    "y": "PDemB_I86wgSR-uBKWXaxhiQ_kLX-M5JVno8HtENIbk", "crv": "P-256" };

  var STORE_KEY = 'cf_license';        // 激活码落盘处
  var INSTALL_KEY = 'cf_install_id';   // 本机安装 ID（付款时带给服务端，续费/退款靠它关联）
  var API = 'https://rules.facailo.xyz/pay';

  function b64uToBuf(s) {
    var b = String(s).replace(/-/g, '+').replace(/_/g, '/');
    while (b.length % 4) b += '=';
    var bin = atob(b), buf = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return buf;
  }
  async function importPub() {
    if (!PUB || typeof PUB !== 'object') throw new Error('NO_PUBLIC_KEY');
    return crypto.subtle.importKey('jwk', PUB, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  }

  // 返回 {ok, payload?, err?}；err: FORMAT/SIG_LEN/BAD_SIGNATURE/EXPIRED/NOT_YET
  async function verify(code) {
    try {
      var m = /^YTT1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(code || '').trim());
      if (!m) return { ok: false, err: 'FORMAT' };
      var body = b64uToBuf(m[1]), sig = b64uToBuf(m[2]);
      if (sig.length !== 64) return { ok: false, err: 'SIG_LEN' };
      var key = await importPub();
      var good = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, body);
      if (!good) return { ok: false, err: 'BAD_SIGNATURE' };
      var payload = JSON.parse(new TextDecoder().decode(body));
      if (payload.exp && Date.now() > payload.exp) return { ok: false, err: 'EXPIRED', payload: payload };
      if (payload.nbf && Date.now() < payload.nbf) return { ok: false, err: 'NOT_YET', payload: payload };
      return { ok: true, payload: payload };
    } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
  }

  function getStored() {
    return new Promise(function (res) {
      try { chrome.storage.local.get(STORE_KEY, function (o) { res(o && o[STORE_KEY] || null); }); }
      catch (e) { res(null); }
    });
  }
  function setStored(v) {
    return new Promise(function (res) {
      try { var o = {}; o[STORE_KEY] = v; chrome.storage.local.set(o, function () { res(v); }); }
      catch (e) { res(v); }
    });
  }

  async function activate(code) {
    var v = await verify(code);
    if (!v.ok) return v;
    await setStored({ code: String(code).trim(), payload: v.payload, at: Date.now() });
    PRO_CACHE = { at: 0, pro: false };   // 立即失效，下一次查询就按新状态走
    return v;
  }
  async function clear() { await setStored(null); PRO_CACHE = { at: 0, pro: false }; return true; }

  /* MEMBERSHIP_MODE：会员体系开关（一行回滚：改回 'preview' 就是旧的预览版行为）。
     'live'    = 按服务端签发的激活码判定：本地验签通过才算 Pro；
                 免费用户按服务端 /pay/quota 计每日额度，批量队列跳购买页。
     'preview' = 本地预览：恒 Pro、不限额、不显示购买入口。 */
  const MEMBERSHIP_MODE = 'live';
  function previewAccess() { return { pro: true, plan: 'lifetime', source: 'local-pro' }; }
  // 当前状态：存的是码 → 每次都重新验签，改时间/伪造 storage 都过不了
  async function status() {
    if (MEMBERSHIP_MODE !== 'live') return previewAccess();
    return statusLegacy();
  }
  async function statusLegacy() {
    var st = await getStored();
    if (!st || !st.code) return { pro: false, plan: 'free', source: 'none' };
    var v = await verify(st.code);
    if (!v.ok) return { pro: false, plan: 'free', source: 'stored', err: v.err };
    var p = v.payload;
    return { pro: true, plan: p.plan || 'pro', id: p.id, exp: p.exp, source: 'stored' };
  }

  function installId() {
    return new Promise(function (res) {
      try {
        chrome.storage.local.get(INSTALL_KEY, function (o) {
          var id = (o && o[INSTALL_KEY]) || '';
          if (id) return res(id);
          id = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID()
             : 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
          var s = {}; s[INSTALL_KEY] = id;
          chrome.storage.local.set(s, function () { res(id); });
        });
      } catch (e) { res(''); }
    });
  }

  // 在线同步（best-effort，绝不影响离线已激活状态）
  async function sync() {
    try {
      var id = await installId();
      if (!id) return { ok: false, reason: 'NO_INSTALL' };
      var r = await fetch(API + '/license?install=' + encodeURIComponent(id), { cache: 'no-store' });
      if (r.status === 404) return { ok: true, found: false };
      if (!r.ok) return { ok: false, reason: 'HTTP' + r.status };
      var j = await r.json();
      if (j.revoked) { await clear(); return { ok: true, revoked: true }; }
      if (!j.license) return { ok: true, found: false };
      var cur = await getStored();
      if (cur && cur.code === j.license) return { ok: true, same: true };
      var v = await activate(j.license);
      return { ok: !!v.ok, updated: !!v.ok, plan: v.payload && v.payload.plan, exp: v.payload && v.payload.exp };
    } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
  }


  /* ===================== 免费每日额度 =====================
     与服务端 /pay/quota 对接。规则：免费版每天 N 次**成功**下载。
       quota()           查当前用量（面板显示剩余次数）
       quotaReserve(t)   开下前预留 —— 返回 {ok:false, error:'LIMIT'} 就是到限额了
       quotaRelease(t)   下载失败/取消时释放，把次数还回去（所以「失败不扣次数」是真的）
     三个设计要点：
       · 本地缓存 30 秒，避免每次渲染都发请求
       · 接口不可用时免费用户的下载**拒绝启动**，避免额度服务故障绕过限制
       · tz 传本地相对 UTC 的分钟偏移，服务端按用户本地自然日重置
     ======================================================== */
  var QUOTA_TTL = 30000;
  var QUOTA_CACHE = { at: 0, data: null };
  function tzMin() { try { return -new Date().getTimezoneOffset(); } catch (e) { return 0; } }

  async function quotaFetch(path, body) {
    var id = await installId();
    if (!id) return { ok: false, error: 'UNAVAILABLE' };
    /* QUOTA_FAIL_CLOSED_TIMEOUT: bound a stalled request and surface an explicit denial to the caller. */
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (!controller) return { ok: false, error: 'UNAVAILABLE' };
    var timer = setTimeout(function () { try { controller.abort(); } catch (e) {} }, 5000);
    try {
      var r;
      if (body) {
        r = await fetch(API + path, {
          method: 'POST', cache: 'no-store', signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({ install: id, tz: tzMin() }, body)),
        });
      } else {
        r = await fetch(API + path + '?install=' + encodeURIComponent(id) + '&tz=' + tzMin(), { cache: 'no-store', signal: controller.signal });
      }
      if (!r.ok) return { ok: false, error: 'UNAVAILABLE' };
      return await r.json();
    } catch (e) { return { ok: false, error: 'UNAVAILABLE' }; }
    finally { clearTimeout(timer); }
  }

  /* PRO_SKIPS_QUOTA：已激活（本地验签通过）时不限次数。
     缓存的 status 避免每次渲染都重验一遍签名（验签是异步 WebCrypto，有开销）。 */
  var PRO_CACHE = { at: 0, pro: false };
  async function isPro() {
    if (Date.now() - PRO_CACHE.at < 5000) return PRO_CACHE.pro;
    var st = await status();
    PRO_CACHE = { at: Date.now(), pro: !!(st && st.pro) };
    return PRO_CACHE.pro;
  }
  function unlimited() {
    /* pro:true 不能少 —— 面板 quotaBar() 靠它决定是否静默 */
    return { ok: true, pro: true, plan: 'lifetime', limit: 0, used: 0, remaining: 0, unlimited: true };
  }

  async function quota(force) {
    if (await isPro()) return unlimited();
    if (!force && QUOTA_CACHE.data && (Date.now() - QUOTA_CACHE.at) < QUOTA_TTL) return QUOTA_CACHE.data;
    var j = await quotaFetch('/quota');
    if (j && j.ok) { QUOTA_CACHE = { at: Date.now(), data: j }; return j; }
    return QUOTA_CACHE.data || { ok: false, offline: true };
  }

  /** 同步读缓存（渲染路径用，不发网络）：拿不到就返回 null */
  function quotaCached() {
    /* PRO_SKIPS_QUOTA：同步路径不能 await 验签，用最近一次 isPro 的结论。
       没结论时返回 null（调用方按「未知」处理，不会误拦）。 */
    if (PRO_CACHE.pro) return unlimited();
    return QUOTA_CACHE.data || null;
  }

  async function quotaReserve(ticket) {
    /* PRO_SKIPS_QUOTA：已激活就不占免费额度、也不问服务端 */
    if (await isPro()) return unlimited();
    var j = await quotaFetch('/quota', { action: 'reserve', ticket: String(ticket || '') });
    if (j && j.ok === true) { QUOTA_CACHE = { at: Date.now(), data: j }; return j; }
    if (j && j.error === 'LIMIT') {
      QUOTA_CACHE = { at: Date.now(), data: Object.assign({}, j, { ok: true }) };
      return Object.assign({}, j, { ok: false, error: 'LIMIT' });
    }
    return { ok: false, error: 'UNAVAILABLE' };
  }

  async function quotaRelease(ticket) {
    var j = await quotaFetch('/quota', { action: 'release', ticket: String(ticket || '') });
    if (j && j.ok) QUOTA_CACHE = { at: Date.now(), data: j };
    return j;
  }

  var G = typeof globalThis !== 'undefined' ? globalThis
        : (typeof self !== 'undefined' ? self : window);
  G.CF_License = {
    verify: verify, activate: activate, status: status, clear: clear,
    STORE_KEY: STORE_KEY, INSTALL_KEY: INSTALL_KEY, installId: installId, sync: sync,
    isPro: isPro, quota: quota, quotaCached: quotaCached, quotaReserve: quotaReserve, quotaRelease: quotaRelease, tzMin: tzMin,
  };
})();
