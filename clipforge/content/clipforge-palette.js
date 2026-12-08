// ============================================================================
// ClipForge Studio — palette + language injection
// Registered as a content script (ISOLATED world) in the manifest.
// Runs before panel.js applies ui_theme, and re-applies on storage change.
// ============================================================================
(() => {
  const PALETTES = ['midnight', 'graphite', 'forest', 'amber', 'rose', 'ocean'];
  const DEFAULT = 'midnight';
  const KEY = 'cf_palette';
  const LANG_KEY = 'cf_lang';
  /* 明暗模式：system | dark | light。
     原来这个属性由上游 persistent_state.ui_theme 驱动（panel.js + serde 那套），
     我们接管成自己的键，这样删掉 panel.js 后明暗模式仍可用。 */
  const THEME_KEY = 'cf_theme_mode';
  const THEMES = ['system', 'dark', 'light'];
  const DEFAULT_THEME = 'system';

  // 读取持久化设置（扩展自己的 storage.local，与 persistent_state 分开放）
  const readLocal = async () => {
    try {
      const s = await chrome.storage.local.get([KEY, LANG_KEY, THEME_KEY]);
      const th = THEMES.includes(s[THEME_KEY]) ? s[THEME_KEY] : DEFAULT_THEME;
      return { palette: s[KEY] || DEFAULT, lang: s[LANG_KEY] || 'auto', themeMode: th };
    } catch { return { palette: DEFAULT, lang: 'auto', themeMode: DEFAULT_THEME }; }
  };

  const applyPalette = (p) => {
    const name = PALETTES.includes(p) ? p : DEFAULT;
    // 文档根与所有 shadow root 都要设：面板组件在 shadow DOM 里
    const set = (root) => {
      try { root.documentElement.setAttribute('data-cf-theme', name); } catch {}
    };
    set(document);
    // 遍历所有 open shadow root
    const walk = (r) => {
      for (const el of r.querySelectorAll('*')) {
        if (el.shadowRoot) { set({ documentElement: el.shadowRoot }); walk(el.shadowRoot); }
      }
    };
    walk(document);
  };

  /* 应用明暗模式：写到 <html theme="...">，主题 CSS 的 html:root[theme=...] 会接住。
     必须写在**文档根**上（不是 shadow 里）—— color-scheme 是继承的，根上设一次即可。 */
  const applyThemeMode = (mode) => {
    const m = THEMES.includes(mode) ? mode : DEFAULT_THEME;
    try { document.documentElement.setAttribute('theme', m); } catch {}
    try { document.documentElement.setAttribute('data-cf-theme-mode', m); } catch {}
  };

  // 浏览器界面语言（chrome.i18n.getUILanguage 在 ISOLATED world 可用）
  const browserLang = () => {
    try { return chrome.i18n.getUILanguage(); } catch { return 'en'; }
  };

  const applyLang = () => {
    document.documentElement.setAttribute('data-cf-lang', 'en');
    document.documentElement.lang = 'en';
  };

  // 面板组件是异步渲染的，shadow root 出现晚于本脚本
  const startWatch = () => {
    let mo;
    const ensure = () => {
      const { palette, lang } = window.__cfState || {};
      if (palette) applyPalette(palette);
      if (lang !== undefined) applyLang(lang);
      mo?.disconnect();
      mo = new MutationObserver(() => {
        if (window.__cfState?.palette) applyPalette(window.__cfState.palette);
      });
      mo.observe(document.documentElement, { childList: true, subtree: true });
      // 兜底：shadow root 渲染完再刷一次
      setTimeout(() => { if (window.__cfState?.palette) applyPalette(window.__cfState.palette); }, 400);
      setTimeout(() => { if (window.__cfState?.palette) applyPalette(window.__cfState.palette); }, 1200);
    };
    ensure();
  };

  window.__cfPaletteReady = (async () => {
    const s = await readLocal();
    window.__cfState = s;
    applyPalette(s.palette);
    applyLang(s.lang);
    applyThemeMode(s.themeMode);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startWatch);
    } else startWatch();
  })();

  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local') return;
      if (ch[THEME_KEY]) applyThemeMode(ch[THEME_KEY].newValue);
      if (ch[KEY]) { window.__cfState = { ...(window.__cfState || {}), palette: ch[KEY].newValue }; applyPalette(ch[KEY].newValue); }
    });
  } catch {}

  // 暴露给设置页调用
  window.__cfSetPalette = (p) => {
    window.__cfState = { ...(window.__cfState || {}), palette: p };
    applyPalette(p);
    chrome.storage.local.set({ [KEY]: p }).catch(() => {});
  };
  window.__cfGetPalette = () => (window.__cfState || {}).palette || DEFAULT;
  window.__cfPalettes = PALETTES;
  window.__cfSetThemeMode = (m) => {
    const v = THEMES.includes(m) ? m : DEFAULT_THEME;
    window.__cfState = { ...(window.__cfState || {}), themeMode: v };
    applyThemeMode(v);
    chrome.storage.local.set({ [THEME_KEY]: v }).catch(() => {});
  };
  window.__cfGetThemeMode = () => (window.__cfState || {}).themeMode || DEFAULT_THEME;
  window.__cfThemes = THEMES;
})();
