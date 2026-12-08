/* ClipForge · 抖音平台策略（独立文件）
   ------------------------------------------------------------------
   用户要求（2026-10-09）：「把每一个视频平台分开做一个文件，经常改一个平台其他文件就出问题」；
   用户要求（2026-10-10）：「所有单独的视频平台都要单独一个规则，修改后不影响其他平台」
   「主页不要抓取视频，只有详情页才抓取」；
   用户要求（2026-10-11）：「最极致的做到能远程发版」。

   ★ P1 数据驱动（2026-10-11）：本文件里的**站点逻辑已全部搬到规则数据**，
     见 content/clipforge-site-rules.js 的 douyin 条目 params 下三段：
       · detail —— 内页判定（path/query 槽位）
       · active —— 当前视频探针（URL → 累积索引 desc/duration → DOM 时长）
       · panel  —— 选行/累积（mode:'accumulate' + notDetail:'single'）
     执行它们的是引擎里的**通用解释器**（content/clipforge-v3-ui.js 的 capsDetail /
     DATA_ACTIVE_FN / dataPanelFilter），那些解释器**不含任何站点名**。
     → 改抖音 = 改上面那段 JSON → `node rules/sync-source.mjs` → `node rules/deploy-rules.mjs`
       → **扩展不用改代码、不用重新发版**（远程规则下发即生效）。

   本文件因此只剩两样东西：
     · match(url)  —— 是否抖音页（"平台注册"，最小信息）
     · 测试钩子    —— verify-dy-contract.mjs 的 D 段用（仅测试，非产品逻辑）
   ★ EMPTY_HINT_DATA（2026-10-12）：emptyHint 也搬进规则数据了（params.emptyHint {detail,other}）→
     改引导文案只改 JSON + 远程发版，**不用发版扩展**。
   ------------------------------------------------------------------ */
(function () {
  const CF = window.CFPlatform;
  if (!CF) return;

  const isDyUrl = (url) => /(^|\.)douyin\.com\//i.test(String(url || ''));

  /* 测试钩子（verify-dy-contract.mjs 的 D 段）。仅测试用；
     产品路径的内页判定已由规则数据 detail 段 + 引擎 capsDetail 解释器负责。 */
  const isDetailUrl = (u) => /\/video\/\d{6,}/.test(String(u || '')) || /[?&]modal_id=\d{6,}/.test(String(u || ''));
  try { window.__cfDyIsDetail = isDetailUrl; } catch (e) {}

  CF.register({
    id: 'douyin',
    match: isDyUrl,
    /* emptyHint 已数据化（规则 params.emptyHint），此处不再声明 JS 实现 */
  });
})();
