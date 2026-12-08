// [ClipForge] download worker 宿主页
// 普通扩展页面（非 offscreen）：实测只有在这里 new Worker 才能正常跑，
// 放进 offscreen 文档会在模块加载时抛 "Li is not defined"。
//
// [5t4] 为什么这里要**主动回报 is_ready**：
//   原实现只由 SW 在 fv() 之后广播一次 is_ready 并等 10s。
//   而本页是 fv() 刚创建的，worker 还在加载 → 那次广播必然落空 →
//   SW 报 "Timed out waiting for the worker to start"，任务永远停在 queuing。
//   这里改为：worker 就绪后由本页反向通知 SW（补发若干次，容忍 SW 还没挂上监听）。
//
// [5t5] 通道修正（2026-10 实测定位）：
//   旧实现有两处错，导致 SW 的 Bn() 永远等不到 is_ready_success：
//     ① 用 w.postMessage() 直接发 —— 但 worker 的 sr() 监听的是
//        BroadcastChannel("worker_service")，不是 worker.onmessage，消息根本收不到；
//     ② channel 写成 0(FromInjectedToService) —— worker 只认 2(FromServiceToWorker)，
//        通道不符直接丢弃。
//   正确做法：走 BroadcastChannel("worker_service") + channel 2。
(() => {
  if (globalThis.__cfWorker) return;
  const URL_ = chrome.runtime.getURL("/download_worker/main-v2.js");
  let w;
  try { w = new Worker(URL_, { type: "module" }); }
  catch (e) { console.error("[ClipForge] worker create failed:", e); return; }
  globalThis.__cfWorker = w;
  w.addEventListener("error", (e) => {
    try { console.error("[ClipForge] worker error:", (e && e.message) || e); } catch (_) {}
  });

  // SW 与 worker 约定的通道号（见 service/main-v2.js 的 CH 枚举）
  const FromServiceToWorker = 2;   // Service → Worker
  const FromWorkerToService = 3;   // Worker → Service

  let bc;
  try { bc = new BroadcastChannel("worker_service"); }
  catch (e) { console.error("[ClipForge] BroadcastChannel unavailable:", e); return; }

  // 观察 worker 是否回话（诊断用，不影响流程）
  bc.addEventListener("message", (ev) => {
    try {
      const d = ev && ev.data;
      if (d && d.channel === FromWorkerToService && d.msg && d.msg.name === "is_ready_success") {
        globalThis.__cfWorkerReady = true;
      }
    } catch (_) {}
  });

  // 反向补发 is_ready：SW 的 Bn() 在等 is_ready_success，
  // 我们主动问它要活干（多发几次，覆盖它还没开始监听的时间窗）。
  const ping = () => {
    try { bc.postMessage({ msg: { name: "is_ready", data: null }, channel: FromServiceToWorker }); }
    catch (e) { try { console.error("[ClipForge] ping failed:", e); } catch (_) {} }
  };
  let n = 0;
  const iv = setInterval(() => {
    ping();
    if (globalThis.__cfWorkerReady || ++n >= 20) clearInterval(iv);
  }, 400);
  ping();
})();
