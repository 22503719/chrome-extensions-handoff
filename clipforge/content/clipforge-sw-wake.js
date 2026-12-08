/* ============================================================================
   ClipForge Studio — SW 唤醒探针
   ---------------------------------------------------------------------------
   为什么需要它（dailymotion 一直 0 found 的根因）：
     MV3 的 Service Worker 会被浏览器休眠回收。页面刚打开时 SW 可能**还没启动**，
     于是 webRequest.onResponseStarted 的监听器也没注册 ——
     等用户点开面板、SW 被唤醒注册上监听器时，页面里的媒体早就请求完了。

     实测 dailymotion：
       页面确实请求了 cdndirector.dailymotion.com/cdn/manifest/video/x2jvvep.m3u8
       但 SW 的 discovered 是空的，inspectResponse 一次都没被调用（sniff 诊断 0 条）

   做法：在所有页面 document_start 发一条极轻量的消息把 SW 叫醒。
     · 只在「SW 还没起」时发（用 ping/pong 判活），不会每次都发
     · 失败静默，绝不影响页面
   ========================================================================== */
(function () {
  'use strict';
  try {
    /* ★ CF_PING 探针（P0′，2026-10-10，S1）：面板用「探活」确认"我要跟随哪个页面"，
       取代原来「最近访问过的网页标签」的**猜测**（那个猜法会把别的站的行显示到当前页，
       实测接管模式下 8 套回归 5 套因此假失败）。
       参考上游 ext-ytt：`findYouTubeTab()` 用内容脚本 PING 确认页面身份
       （其注释原文：「activeTab 在"popup 被当普通标签打开"这类场景会指向扩展页，故用内容脚本探活」）。
       本探针**只回应、不主动做事**，对页面零影响；本脚本 matches:<all_urls> 无排除，所有站都有。 */
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      try {
        if (!msg || msg.type !== 'CF_PING') return false;
        sendResponse({ ok: true, url: location.href, host: location.hostname || '' });
      } catch (e) { /* 忽略 */ }
      return false;   // 不用异步回包，减少竞态
    });
  } catch (e) { /* 忽略 */ }
  try {
    if (window.__cfSwWakeProbe) return;
    window.__cfSwWakeProbe = true;
    chrome.runtime.sendMessage({ name: 'cf_wake' }, () => {
      // 回调被调用 = SW 已醒；顺手清掉 void 以抑制「Unchecked runtime.lastError」
      void chrome.runtime.lastError;
    });
  } catch (e) { /* 扩展被禁用/重载中，忽略 */ }
})();