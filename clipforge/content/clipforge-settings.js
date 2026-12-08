// ============================================================================
// ClipForge Studio — 自研设置页
// 替代上游的 com-settings（panel.js + 两层 shadow DOM）。
// 设计取舍见 clipforge-settings.html 顶部注释。
// ============================================================================
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const store = {
    async get(keys) { try { return await chrome.storage.local.get(keys); } catch { return {}; } },
    async set(o) { try { await chrome.storage.local.set(o); } catch {} },
  };
  const toast = (msg) => {
    // 极简提示：不引入额外依赖
    let el = $('cf-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cf-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);' +
        'background:var(--cf-accent);color:#fff;font-size:12px;padding:7px 14px;' +
        'border-radius:var(--cf-radius);opacity:0;transition:opacity .18s;pointer-events:none;z-index:9';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = '1';
    clearTimeout(el.__t);
    el.__t = setTimeout(() => { el.style.opacity = '0'; }, 1600);
  };

  /* ── 明暗模式 ── */
  const THEME_LABEL = { system: 'System', dark: 'Dark', light: 'Light' };
  function renderTheme() {
    const cur = (window.__cfGetThemeMode && window.__cfGetThemeMode()) || 'system';
    const box = $('theme');
    box.innerHTML = '';
    for (const m of (window.__cfThemes || ['system', 'dark', 'light'])) {
      const b = document.createElement('button');
      b.textContent = THEME_LABEL[m] || m;
      b.setAttribute('aria-pressed', String(m === cur));
      b.onclick = () => { window.__cfSetThemeMode(m); renderTheme(); toast('Theme: ' + (THEME_LABEL[m] || m)); };
      box.appendChild(b);
    }
  }

  /* ── 配色 ── */
  const PAL_LABEL = { midnight: 'Midnight', graphite: 'Graphite', forest: 'Forest', amber: 'Amber', rose: 'Rose', ocean: 'Ocean' };
  function renderPalette() {
    const cur = (window.__cfGetPalette && window.__cfGetPalette()) || 'midnight';
    const box = $('palette');
    box.innerHTML = '';
    for (const p of (window.__cfPalettes || [])) {
      const b = document.createElement('button');
      b.textContent = PAL_LABEL[p] || p;
      b.setAttribute('aria-pressed', String(p === cur));
      b.onclick = () => { window.__cfSetPalette(p); renderPalette(); toast('Palette: ' + (PAL_LABEL[p] || p)); };
      box.appendChild(b);
    }
  }

  /* ── 并发数（worker 读的就是 cf_yt_par）；默认 2（用户要求 2026-10：默认2线程 + 隐藏线程按钮） ── */
  async function loadPar() {
    const s = await store.get('cf_yt_par');
    const v = Number(s.cf_yt_par);
    $('par').value = String(Number.isFinite(v) && v >= 1 && v <= 16 ? v : 2);
  }
  $('par').addEventListener('change', async () => {
    let v = Math.round(Number($('par').value) || 2);
    v = Math.max(1, Math.min(16, v));
    $('par').value = String(v);
    await store.set({ cf_yt_par: v });
    toast('Parallel connections: ' + v);
  });

  /* ── 下载目录偏好（用户要求：能自己设置目录）──
       浏览器不允许扩展设绝对目录，能设的是：子文件夹（相对下载目录）与「每次另存为」。
       子文件夹必须净化：Windows 非法字符、控制字符、首尾斜杠都去掉，避免下载直接抛错。 */
  const cleanSubdir = (v) => String(v || '')
    .replace(/[<>:"|?*\x00-\x1f]/g, '').replace(/\//g, '-').replace(/^\.+/, '')
    .trim().slice(0, 40);
  /* 建议列表 = 你实际用过的子文件夹（从扩展自己的下载记录路径里提取）
     + 常用名。浏览器不允许枚举磁盘目录，所以"手动选择"只能用「用过的 + 手打」两种来源。 */
  async function fillSubdirOptions() {
    try {
      const st = await chrome.storage.session.get('global_session_state');
      const root = (st && st.global_session_state && st.global_session_state.__serde_val) || {};
      const dls = (root.downloaded && root.downloaded.__serde_val) || [];
      const names = new Set(['ClipForge', 'Videos']);
      for (const item of dls) {
        const o = (item && item.__serde_val) || item || {};
        const p = String(o.path || o.filename || '');
        const i = p.indexOf('/');
        if (i > 0) names.add(p.slice(0, i));
      }
      const dl = $('subdirList');
      if (dl) {
        dl.textContent = '';
        for (const n of names) { const o = document.createElement('option'); o.value = n; dl.append(o); }
      }
    } catch (e) {}
  }
  async function loadDlPrefs() {
    const s = await store.get(['cf_subdir', 'cf_saveas']);
    $('subdir').value = cleanSubdir(s.cf_subdir || '');
    const on = s.cf_saveas === true;
    const seg = $('saveas');
    seg.textContent = '';
    for (const [v, t] of [[false, 'Off'], [true, 'On']]) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = t;
      b.setAttribute('aria-pressed', String(v === on));
      b.onclick = async () => {
        await store.set({ cf_saveas: v });
        await loadDlPrefs();
        toast('Ask where to save: ' + (v ? 'On' : 'Off'));
      };
      seg.append(b);
    }
  }
  $('subdir').addEventListener('change', async () => {
    const v = cleanSubdir($('subdir').value);
    $('subdir').value = v;
    await store.set({ cf_subdir: v });
    toast(v ? ('Subfolder: ' + v) : 'Subfolder cleared');
  });


  $('batch').onclick = () => {
    if (window.parent !== window) window.parent.postMessage({cfOpenBatch:true}, location.origin);
    else chrome.tabs.create({ url: chrome.runtime.getURL('content/sidebar.html?batch=1') });
  };
  /* ── 下载目录 / 清除记录 ── */
  $('folder').onclick = () => { try { chrome.downloads.showDefaultFolder(); } catch { toast('Cannot open folder'); } };
  $('clear').onclick = async () => {
    try {
      const n = await CF_UX.clearCompleted();
      toast('Cleared ' + n + ' entr' + (n === 1 ? 'y' : 'ies'));
    } catch { toast('Clear failed'); }
  };

  /* ── 会员状态 ── */
  async function renderPlan() {
    let st = { pro: false, plan: 'free' };
    try { st = await window.CF_License.status(); } catch {}
    const preview = st.source === 'local-pro';
    $('planPill').textContent = preview ? 'Preview access' : st.pro ? 'PRO · ' + ({monthly:'Monthly', yearly:'Yearly', lifetime:'Lifetime'}[st.plan] || 'Active') : 'Free';
    $('planPill').className = 'pill' + (st.pro ? ' ok' : '');
    $('planNote').textContent = preview ? 'All features included in this build' : st.pro ? 'Your PRO access is active' : 'Your download allowance is shown in the video panel';
    $('upgrade').textContent = 'View plan';
  }
  $('upgrade').onclick = () => {
    chrome.tabs.create({url: chrome.runtime.getURL('content/clipforge-membership.html')}).catch(() => toast('Could not open your plan'));
  };

  /* ── 站点规则 ──
     ★ 不能发 chrome.runtime.sendMessage({name:'cf_rules_status'})：
       那条消息由**内容脚本** clipforge-site-page.js 处理，
       而设置页是扩展页 —— 发出去没有任何人接，永远「未加载」。
       改为直接用规则模块自己暴露的 window.CF_RULES。 */
  async function renderRules() {
    /* 等 CF_RULES 就绪：正常靠 <script> 顺序保证，
       但万一顺序或时序有偏差，等一小会儿比直接报错更稳。 */
    let R = window.CF_RULES;
    for (let k = 0; k < 20 && !R; k++) {
      await new Promise((r) => setTimeout(r, 150));
      R = window.CF_RULES;
    }
    if (!R) {
      $('rulesPill').textContent = 'Not loaded';
      $('rulesNote').textContent = 'Rules module not ready';
      return;
    }
    try {
      const info = await CF_UX.rulesStatus();
      $('rulesPill').textContent = 'v' + info.version;
      $('rulesPill').className = 'pill' + (info.source === 'cached' ? ' ok' : '');
      $('rulesNote').textContent = info.source === 'cached'
        ? ('Cached rules · ' + info.sites + ' sites' + (info.checkedAt ? ' · Last checked ' + new Date(info.checkedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''))
        : 'Built-in rules · ' + info.sites + ' sites · Automatic updates are checked in the background';
    } catch (e) {
      $('rulesPill').textContent = 'Read failed';
      $('rulesNote').textContent = String((e && e.message) || e).slice(0, 90);
    }
  }
  $('reload').onclick = async () => {
    $('reload').disabled = true;
    try {
      const R = window.CF_RULES;
      if (!R) throw new Error('rules module missing');
      const started = Date.now();
      let timer;
      try {
        await Promise.race([R.loadSiteRules(true), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Update timed out')), 10000); })]);
      } finally { clearTimeout(timer); }
      const info = await CF_UX.rulesStatus();
      toast(info.source === 'cached' && info.checkedAt >= started
        ? 'Site updates checked' : 'Could not check for updates. Existing rules are still active.');
    } catch (e) { toast('Could not check for updates. Existing rules are still active.'); }
    $('reload').disabled = false;
    renderRules();
  };

  /* ── 扩展代码更新 ──
     Chrome/Edge 商店负责自动下载并安装代码；此按钮只触发浏览器商店检查。
     待安装更新时不调用 runtime.reload()，避免打断正在进行的下载。 */
  const extensionVersion = (() => {
    try { return chrome.runtime.getManifest().version || ''; } catch { return ''; }
  })();
  $('extensionUpdateVersion').textContent = extensionVersion ? 'v' + extensionVersion : 'Unavailable';
  const updateStatus = $('extensionUpdateStatus');
  const updateButton = $('extensionUpdateCheck');
  const updateMessage = (status, details) => {
    if (status === 'update_available') {
      const version = details && details.version ? ' v' + details.version : '';
      return 'Update' + version + ' is ready. Close ClipForge pages so the browser can install it when idle.';
    }
    if (status === 'no_update') {
      return 'You have the latest version available from this browser store. ZIP installations still need manual updates.';
    }
    if (status === 'throttled') {
      return 'The browser is checking too often. Wait a few minutes before checking again.';
    }
    return 'This installation has no store update source. Install from Chrome Web Store or Edge Add-ons to receive code updates.';
  };
  updateButton.onclick = () => {
    if (updateButton.disabled) return;
    updateButton.disabled = true;
    updateStatus.textContent = 'Checking the browser store…';
    let settled = false;
    let timer = 0;
    const finish = (message) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      updateStatus.textContent = message;
      updateButton.disabled = false;
    };
    timer = setTimeout(() => finish(updateMessage('unavailable')), 15000);
    try {
      const check = chrome.runtime.requestUpdateCheck;
      if (typeof check !== 'function') throw new Error('Store update check is unavailable');
      check.call(chrome.runtime, (status, details) => {
        const error = chrome.runtime.lastError;
        finish(error ? updateMessage('unavailable') : updateMessage(status, details));
      });
    } catch {
      finish(updateMessage('unavailable'));
    }
  };
  try {
    chrome.runtime.onUpdateAvailable.addListener((details) => {
      if (!updateButton.disabled) updateStatus.textContent = updateMessage('update_available', details);
    });
  } catch {}

  /* ── 版本 ── */
  try { $('ver').textContent = 'v' + chrome.runtime.getManifest().version; } catch {}

  Promise.resolve(window.__cfPaletteReady).then(() => { renderTheme(); renderPalette(); });
  loadPar();
  loadDlPrefs();
  fillSubdirOptions();
  renderPlan();
  renderRules();
})();
