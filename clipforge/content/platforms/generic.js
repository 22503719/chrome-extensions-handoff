/* ClipForge · 通用（其它站点）平台策略
   ------------------------------------------------------------------
   用户要求（2026-10-09）：一个平台一个文件；**没被任何平台文件覆盖的站点**走这里。
   这里刻意什么都不做（所有 hook 都返回「不处理」）：
     · 站点规则类站点（抖音 / B 站 / Vimeo / Facebook / Reddit / Bluesky …）
       的数据来自 content/clipforge-site-rules.js（每站一段规则），
       面板侧不需要平台分支；
     · 通用嗅探（HLS/MP4 直链）本来就是平台无关的。
   新增平台时：复制 youtube.js / tiktok.js 的结构，写一个 <平台>.js，
   在 sidebar.html / popup.html 里加一行 <script>，**不要**回去改共享面板。
   ------------------------------------------------------------------ */
(function () {
  const CF = window.CFPlatform;
  if (!CF) return;

  CF.register({
    id: 'generic',
    match: () => true,              /* 兜底：永远命中（注册顺序在最后） */
    /* ★ 收尾（2026-10-11）：原来这里挂四个**恒等/空**钩子（dropFragments 返回原表、
       groupKeyFirst/Fallback 返回空串、singleFilter 返回 null）。
       引擎的调用点都是「有钩子才调」，删掉后自动落到**数据分支**
       （caps.fragments / caps.group / caps.panel）—— 未配规则的站点 caps 为空 → 行为与原来完全一致。
       这样"兜底平台"也不再需要 JS 钩子。 */
  });
})();
