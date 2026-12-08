/* ClipForge 平台策略注册表
   ------------------------------------------------------------------
   用户要求（2026-10-09）：「把每一个视频平台分开做一个文件，经常改一个平台其他文件就出问题」。
   约定：
     · 一个平台一个文件（content/platforms/<平台>.js），只在自己的文件里写平台判断；
     · 共享面板 content/clipforge-v3-ui.js **不再内联任何平台分支**，只调 CFPlatform 的统一入口；
     · 加载顺序见 sidebar.html / popup.html：core.js → 各平台 → clipforge-v3-ui.js。

   策略对象（都可选，缺省即不处理）：
     { id, match(url), dropFragments(list, pageDur), singleFilter(list, ctx), activeProbe() }
     · match(url)                 —— 是否属于本平台（面板跟随的那个标签页 URL）
     · dropFragments(list, dur)   —— 丢掉「不是完整视频」的碎片行
     · singleFilter(list, ctx)    —— 竖向单条 feed 页只留当前条目；返回 null 表示本次不处理
     · activeProbe()              —— 在目标页 MAIN world 执行的探针函数（须无闭包依赖）
   ------------------------------------------------------------------ */
(function () {
  const list = [];

  const CFPlatform = {
    register(p) {
      if (p && typeof p.match === 'function') list.push(p);
    },
    all() { return list.slice(); },
    /** 按 URL 选平台策略；没命中返回 null（由调用方决定兜底行为） */
    pick(url) {
      const s = String(url || '');
      for (const p of list) {
        try { if (p.match(s)) return p; } catch (e) { /* 单个策略出错不影响其它平台 */ }
      }
      return null;
    },
  };

  window.CFPlatform = CFPlatform;
})();
