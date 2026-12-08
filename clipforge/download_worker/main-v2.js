/* ============================================================================
   ClipForge Studio — 下载 worker（自研重写 v2）
   ----------------------------------------------------------------------------
   职责：接收 SW 派发的 download_args，把媒体取回并写入 OPFS，产出 blob URL。

   契约（逆向自旧实现，见 _vdh-ref/extract-worker-*.mjs 的提取结果）
   ─────────────────────────────────────────────────────────────────────────
   【入】BroadcastChannel("worker_service") channel 2，msg.name：
     is_ready          → 回 is_ready_success（启动时也主动发一次）
     download          → data.download_args（serde 包装，需自解）开始下载
     abort_download    → 中止（controller.abort）
     pause_download    → 打暂停标记 + 中止
     revoke_blob_url   → URL.revokeObjectURL(data.blob_url)
   【出】channel 3：
     is_ready_success                     { }
     download_progress  { download_id, progress:{status, percent:{is_known,value},
                                            fetched_bytes_count, output_duration_s} }
     download_result    { download_id, internal_filename, internal_bloburl,
                          ending_reason:{user_abort,e4XX_5XX_failure,
                                         percentage_incomplete,other_failure,message?,status?},
                          aborted_no_partial }
     download_error     { download_id, error }
     cf_strategy / cf_shape / cf_worker_err   诊断（SW 只记日志）

   【16 个策略的 ffmpeg 参数】实测提取，★ 这批参数是行为契约，必须一致：
     http_audio_video_one_source_jsfetch
        -analyzeduration 10M -i jsfetch:<url> -c copy -avoid_negative_ts make_zero -y <out>
     http_audio_video_two_sources_jsfetch
        -analyzeduration 10M -i jsfetch:<url> -i jsfetch:<url_audio>
        -c copy -map 0:v:0 -map 1:a:0? -avoid_negative_ts make_zero -y <out>
     http_strip_audio_jsfetch
        -analyzeduration 10M -i jsfetch:<url> -map 0:a:0 -af aresample
        -c:a libmp3lame -avoid_negative_ts make_zero -y <out>
     http_video_preview_jsfetch
        -analyzeduration 1M -ss 0 -i jsfetch:<url> -t 5 -c copy
        -avoid_negative_ts make_zero -y <out>
     mpd_audio_only
        -analyzeduration 10M -f dash -i jsfetch:<url> [-map 0:m:id:<id>|-map 0:a:0?]
        -c:a libmp3lame [-metadata:s:a:0 language=..] -avoid_negative_ts make_zero -y <out>
     mpd_video_preview
        -analyzeduration 1M -f dash -mpd_video_idx <entry> -mpd_audio_idx 0
        -i jsfetch:<url> -an -t 3 -c copy -avoid_negative_ts make_zero -y <out>
     （m3u8_* / youtube_* / http_audio_video_one_source 见文件末尾的 TODO 说明）

   【OPFS 约定】
     输出文件名 <download_id>.<muxer> 或 <download_id>.<extension>
     libav 通过 onwrite(filename, position, Uint8Array) 回调写入 → L 类写进 OPFS
     完成后 Q() 用 getFile() + createObjectURL 产出 blob URL，SW 再交给 chrome.downloads

   【第三方】
     libav-6.5.7.1-h264-aac-mp3.wasm.mjs / .wasm 是 LGPL 的 ffmpeg 构建产物，
     **不是上游的知识产权**，这里直接 import 复用（它 default 导出工厂函数）。
   ============================================================================ */

import LibAVFactory from './libav-6.5.7.1-h264-aac-mp3.wasm.mjs';

/* ═════════════════ libav 运行前的「胶水」全局 ═════════════════
   libav-*.wasm.mjs 会去读一批 globalThis 上的函数/常量，上游 worker 在
   实例化它之前先挂好（旧实现里的 ar()）。**漏挂就直接抛**：
     实测 ReferenceError: MutateUrl is not defined
       at …/download_worker/libav-6.5.7.1-h264-aac-mp3.wasm.mjs
   下面这几个是从旧实现里逐个提取出来的等价实现（extract-glue.mjs）。
   ═════════════════════════════════════════════════════════════ */

/** 可中止的 sleep：被 abort 时立即返回 {aborted:true} */
async function DoAbortableSleep(ms, signal) {
  let timer;
  await new Promise((res) => {
    const onAbort = () => { clearTimeout(timer); try { signal.removeEventListener('abort', onAbort); } catch (e) {} res(); };
    try { signal.addEventListener('abort', onAbort); } catch (e) {}
    if (signal.aborted) { res(); return; }
    timer = setTimeout(() => { try { signal.removeEventListener('abort', onAbort); } catch (e) {} res(); }, ms);
  });
  return signal.aborted ? { aborted: true, timeout_id: timer } : { timed_out: true, timeout_id: timer };
}

/** 带重试的 fetch：指数退避，单次超时，可被外层 signal 中止 */
async function FetchWithRetry(url, headers, attempts, timeoutMs, baseDelay, bypassCache, signal) {
  const cache = bypassCache ? 'reload' : 'default';
  let last;
  for (let i = 0; i < attempts; i++) {
    const ctrl = new AbortController();
    let combined = ctrl.signal;
    try { combined = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal; } catch (e) { combined = signal || ctrl.signal; }
    const timer = setTimeout(() => ctrl.abort('Timed out after ' + timeoutMs), timeoutMs);
    try {
      const r = await fetch(url, { headers, cache, signal: combined });
      if (r.ok) return r;
      if (r.status === 404 || r.status === 416) return { err_status: r.status };
      last = { err_status: r.status };
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        return (signal && signal.aborted) ? { aborted: true } : { timeout: true };
      }
      last = e;
    } finally { clearTimeout(timer); }
    if (i + 1 >= attempts) break;
    const s2 = await DoAbortableSleep(Math.pow(2, i) * baseDelay, signal || new AbortController().signal);
    if (s2.aborted) return { aborted: true };
  }
  return last;
}

/** 找 PNG IEND 块结束位置（libav 的 jsfetch 用它切分 png 分片） */
function FindPngSliceIndex(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  const iend = [73, 69, 78, 68, 174, 66, 96, 130];
  for (let i = 0; i < sig.length; i++) if (buf[i] !== sig[i]) return -1;
  const il = iend.length, n = buf.length;
  if (il === 0 || il > n) return -1;
  const first = iend[0];
  for (let i = sig.length; i <= n - il; i++) {
    if (buf[i] !== first) continue;
    let ok = true;
    for (let j = 1; j < il; j++) if (buf[i + j] !== iend[j]) { ok = false; break; }
    if (ok) return i + il;
  }
  return -1;
}

function installLibavGlobals() {
  globalThis.FetchWithRetry = FetchWithRetry;
  globalThis.DoAbortableSleep = DoAbortableSleep;
  globalThis.FindPngSliceIndex = FindPngSliceIndex;
  globalThis.MutateUrl = (t) => t;          // URL 改写的钩子，默认恒等
  globalThis.MAX_FETCH_ATTEMPTS = 6;
  globalThis.MAX_READ_ATTEMPTS = 6;
  /* Emscripten 生成的模块会摸 Object.prototype._a.requestAnimation，
     上游 worker 用这个临时属性把它补上再删掉。不加会抛。 */
  try {
    Object.defineProperty(Object.prototype, '_a', { get() { return this; }, configurable: true });
    // eslint-disable-next-line no-undef
    _a.requestAnimation = () => {};
    delete Object.prototype._a;
  } catch (e) {}
}
installLibavGlobals();

/* ───────────────────────── 通道与消息 ───────────────────────── */
const CH_TO_WORKER = 2;
const CH_FROM_WORKER = 3;
const BC_NAME = 'worker_service';

let bc = null;
function ensureBC() {
  if (bc) return bc;
  try {
    bc = new BroadcastChannel(BC_NAME);
    bc.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || d.channel !== CH_TO_WORKER || !d.msg) return;
      try { onMessage(d.msg.name, d.msg.data); } catch (e) { post('cf_worker_err', { kind: 'onMessage', msg: String(e) }); }
    });
  } catch (e) { /* 无 BroadcastChannel 就没法工作 */ }
  return bc;
}
function post(name, data) {
  const b = ensureBC();
  if (!b) return;
  try { b.postMessage({ msg: { name, data }, channel: CH_FROM_WORKER }); } catch (e) {}
}

/* worker 侧诊断：写进 storage.local，SW 的事件日志抓不到 worker 内部时序 */
function diag2(k, v) {
  try { post('cf_worker_err', { kind: k, msg: String(v) }); } catch (e) {}
}

/* ───────────────────── serde 解码（SW 发来的是包装形态） ───────────────────── */
function un(v) {
  if (v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(un);
  const tag = v.__serde_tag;
  if (!tag) { const o = {}; for (const k of Object.keys(v)) o[k] = un(v[k]); return o; }
  const val = v.__serde_val;
  switch (tag) {
    case 'none': return null;
    case 'some': return un(val);
    case 'primitive':
    case 'url': return un(val);
    case 'object': { const o = {}; for (const k of Object.keys(val || {})) o[k] = un(val[k]); return o; }
    case 'array': return (val || []).map(un);
    case 'headers': {
      // headers 是 [[name, value], ...]（也可能是 serde 包装的二元组）
      const h = new Headers();
      for (const pair of val || []) {
        try {
          const p = un(pair);
          if (Array.isArray(p) && p.length >= 2) h.append(String(p[0]), String(p[1]));
          else if (p && typeof p === 'object') h.append(String(p.name || ''), String(p.value || ''));
        } catch (e) {}
      }
      return h;
    }
    case 'map': {
      const o = {};
      for (const pair of val || []) if (Array.isArray(pair)) o[String(un(pair[0]))] = un(pair[1]);
      return o;
    }
    default: return un(val);
  }
}
/** 兼容「整体包装」与「逐字段包装」两种 download_args 形态 */
function unpackArgs(a) {
  if (!a || typeof a !== 'object') return {};
  if (a.__serde_tag) { const p = un(a); return (p && typeof p === 'object') ? p : {}; }
  const out = {};
  for (const k of Object.keys(a)) out[k] = un(a[k]);
  return out;
}

/* ═══════════ 分片内 Range 并行 ═══════════
   实测（bench-yt-strategy.mjs，在扩展 SW 里跑、cache:'no-store' 去缓存）：
     单连接整段 0.03 MB/s ／ Range 2 路 0.62 ／ Range 4 路 0.87 ／
     Range 8 路 0.87 ／ Range 16 路 0.89 ／ Range 32 路 0.66
     → 约 30 倍；4–16 路是甜点，过了反而退化。

   ★ YouTube 的 videoplayback URL **本身带 range= 查询参数**，
     只加 Range 请求头会与之冲突被拒。正确做法与 YouTube 播放器一致：
     **改写 URL 里的 range= 参数**；URL 没有该参数时退回用 Range 头。

   ⚠ 这两个函数曾整段漏掉：补丁脚本报告「已实现」，但定义并未落盘，
     调用处抛 ReferenceError: fetchBufRanged is not defined ——
     表现是 YouTube 下载 300s 超时、诊断里只有 softErr [object Object]，
     很容易误判成「YouTube 这条路走不通」。所以落地后必须校验。 */
/* 分块大小：实测扫描（YouTube 1080p 255.9MB，同机同网）
       0.5 MB → 334.7s (0.76 MB/s)
       4   MB → 153.8s (1.66 MB/s)
       8   MB →  96.9s (2.64 MB/s)   ← 最优，且快过旧 worker 的 123.2s (2.08 MB/s)
     小块的问题是**每请求开销**：257MB 用 0.5MB 块要发 ~500 个请求。
     块太大也不好（单请求要等更久、失败重试代价大），16MB 那轮没跑出结果。 */
const CHUNK = 8 * 1024 * 1024;

/* RANGED_PROGRESS：每完成一个 Range 就回调增量字节。
   ★ 不加这个的后果（实测 YouTube 1080p 卡在 4%、速度恒 0）：
     fetchBufRanged 是「整条流下完才返回」的，而 prefetchDirectToBlob
     只在返回后 add_bytes(全长) 报一次 —— 于是音轨（9.8MB）先完成时报一次、
     视频那 250MB 期间**一次都不报**，面板就停在 4%，
     速度又因为是按 fetched 的时间差分算的、fetched 不动而恒为 0。 */
/* STREAM_PROGRESS：流式读取响应体，边收边回调。
   原来用 `await resp.arrayBuffer()` —— 那是「整块下完才返回」，
   于是每 8MB 才报一次进度。实测 YouTube 1.86GB：第一个 8MB 要 10 秒，
   面板这 10 秒收不到任何字节数，进度条只能停在「Starting…」。
   现在按网络到达的每一段回调（调用方是 Tracker.add_bytes，内部 500ms 节流）。 */
async function readStreamProgress(resp, onProgress, expectBytes) {
  const report = (n) => { if (typeof onProgress === 'function') { try { onProgress(n); } catch (e) {} } };
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const b = new Uint8Array(await resp.arrayBuffer());
    report(b.length);
    return b;
  }
  const reader = resp.body.getReader();
  /* ★ READ_PREALLOC：长度可信时**预分配**，边读边写进目标偏移。
     原实现是把每块 push 进 parts[]、读完再 new Uint8Array(got) 逐块 set ——
     所有字节多搬一遍。HLS 每个分片都走这条（分片小于 8MB 时 fetchBufRanged 直接
     返回这里的 head），一个长视频几百个分片，累计不可忽略。
     长度不可信时仍走原来的收集路径。 */
  const _cl = parseInt(resp.headers.get('content-length') || '0', 10) || 0;
  const _hint = Number(expectBytes) > 0 ? Number(expectBytes) : (_cl > 0 ? _cl : 0);
  let out = _hint > 0 ? new Uint8Array(_hint) : null;
  let at = 0, got = 0;
  const parts = []; // 长度超出预分配提示时仍可退回收集模式
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const v = step.value;
    if (!v || !v.length) continue;
    if (out && at + v.length <= out.length) {
      out.set(v, at); at += v.length;
    } else if (out) {
      /* 实际比预估长：把已收部分转成收集模式继续（subarray 是视图，不拷贝） */
      parts.push(out.subarray(0, at));
      parts.push(v);
      out = null; at = 0;
    } else {
      parts.push(v);
    }
    got += v.length;
    report(v.length);
    if (expectBytes && got >= expectBytes) { try { await reader.cancel(); } catch (e) {} break; }
  }
  if (out) return at === out.length ? out : out.subarray(0, at);
  const res = new Uint8Array(got);
  let w = 0;
  for (const p of parts) { res.set(p, w); w += p.length; }
  return res;
}

async function fetchBufRanged(url, headers, signal, par, onProgress, startAt) {
  const mk = (extra) => {
    let h;
    try { h = new Headers(headers); } catch (e) { h = new Headers(); }
    for (const [k, v] of Object.entries(extra || {})) h.set(k, v);
    return h;
  };
  const hasRangeParam = /[?&]range=\d+-\d*/.test(url);
  const withRange = (a, b) => hasRangeParam ? url.replace(/([?&]range=)\d+-\d*/, (_, prefix) => prefix + a + '-' + b) : url;
  const base = Math.max(0, Math.floor(Number(startAt) || 0));
  const firstEnd = base + CHUNK - 1;
  const first = await fetch(withRange(base, firstEnd), {
    headers: hasRangeParam ? mk({}) : mk({ Range: 'bytes=' + base + '-' + firstEnd }), signal, cache: 'default',
  });
  if (!first.ok) throw new Error('HTTP ' + first.status + ' (first block)');
  const rangeOf = (response) => {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') || '');
    return match ? { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) } : null;
  };
  const firstRange = rangeOf(first);
  const head = await readStreamProgress(first, onProgress);
  // 标准 Range 被忽略：200 已是完整文件；续传只取未保存的后缀，不再重复分片。
  if (!hasRangeParam && first.status === 200) {
    if (base > head.length) throw new Error('Range resume offset exceeds full response length');
    return head.subarray(base);
  }
  if ((!hasRangeParam || firstRange) && (!firstRange || firstRange.start !== base
      || firstRange.end < base || firstRange.end > firstEnd || firstRange.total <= firstRange.end
      || head.length !== firstRange.end - base + 1)) {
    throw new Error('Invalid or incomplete first range response');
  }
  let total = firstRange ? firstRange.total : 0;
  if (!total && hasRangeParam) {
    const match = /[?&]range=\d+-(\d*)/.exec(url);
    if (match && match[1]) total = Number(match[1]) + 1;
  }
  diag2('rangedFirst', 'urlRange=' + hasRangeParam + ' st=' + first.status + ' total=' + total + ' got=' + head.length);
  if (!total || !Number.isFinite(total)) return head;
  const out = new Uint8Array(total - base);
  if (head.length > out.length) throw new Error('Invalid first range length');
  out.set(head, 0);
  const jobs = [];
  for (let off = base + head.length; off < total; off += CHUNK) jobs.push([off, Math.min(off + CHUNK - 1, total - 1)]);
  let idx = 0, fail = null;
  const worker = async () => {
    while (idx < jobs.length && !fail) {
      const [a, b] = jobs[idx++];
      try {
        const response = await fetch(withRange(a, b), {
          headers: hasRangeParam ? mk({}) : mk({ Range: 'bytes=' + a + '-' + b }), signal, cache: 'default',
        });
        if (!response.ok) throw new Error('HTTP ' + response.status + ' @' + a);
        const range = rangeOf(response);
        if ((!hasRangeParam && response.status !== 206) || ((!hasRangeParam || range)
            && (!range || range.start !== a || range.end !== b || range.total !== total))) {
          throw new Error('Invalid range response @' + a + ' (expected 206)');
        }
        const chunk = await readStreamProgress(response, onProgress, b - a + 1);
        if (chunk.length !== b - a + 1) throw new Error('Incomplete range length @' + a);
        out.set(chunk, a - base);
      } catch (e) { fail = fail || e; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, par || 4) }, worker));
  if (fail) throw fail;
  return out;
}

/** 分片内 Range 并行的开关（__rangePer > 1 时启用；否则走整段下载） */
let __rangePer = 0;
async function fetchBufMaybeRanged(url, headers, signal, attempts, timeoutMs, onProgress) {
  if (__rangePer > 1) {
    try { return await fetchBufRanged(url, headers, signal, __rangePer, onProgress); }
    catch (e) { diag2('rangedFallback', String((e && e.message) || e).slice(0, 90)); }
  }
  return await fetchBufRetryInner(url, headers, signal, attempts, timeoutMs);
}

/* ───────────────────── OPFS 写入器 ─────────────────────
   实测契约：libav 通过 onwrite(filename, position, Uint8Array) 回调写数据，
   必须用 createSyncAccessHandle 定位写（可断点续传）。
   ─────────────────────────────────────────────────── */
class OpfsWriter {
  constructor() { this.map = new Map(); }
  async open(filename, resume) {
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle(filename, { create: true });
    const writable = await handle.createSyncAccessHandle(resume ? { mode: 'readwrite' } : undefined);
    let size = 0;
    if (resume) { try { size = (await handle.getFile()).size; } catch (e) { size = 0; } }
    this.map.set(filename, { writable, handle, size });
  }
  async onwrite(filename, position, data) {
    const e = this.map.get(filename);
    if (!e) return;
    const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
    await e.writable.write(buf, { at: position });
    e.size += buf.length;
  }
  async close(filename) {
    const e = this.map.get(filename);
    if (!e) return 0;
    await e.writable.close();
    const size = this.map.get(filename) ? this.map.get(filename).size : 0;
    this.map.delete(filename);
    return size || 0;
  }
  async remove(filename) {
    try { await (await navigator.storage.getDirectory()).removeEntry(filename); } catch (e) {}
  }
}

/** OPFS 文件 → blob URL（按扩展名给 MIME；实测旧实现只对 mkv/flv 特殊处理） */
async function toBlobUrl(args, filename) {
  const f = await (await (await navigator.storage.getDirectory()).getFileHandle(filename)).getFile();
  switch (args.extension) {
    case 'mkv': return URL.createObjectURL(new File([f], filename, { type: 'video/x-matroska' }));
    case 'flv': return URL.createObjectURL(new File([f], filename, { type: 'video/x-flv' }));
    default: return URL.createObjectURL(f);
  }
}

/* ───────────────────── 进度上报 ─────────────────────
   progress 形状是契约：{status, percent:{is_known,value}, fetched_bytes_count, output_duration_s}
   queuing 状态下首字节到达会切成 downloading（实测旧实现如此）。
   ───────────────────────────────────────────────── */
class Tracker {
  constructor(downloadId) {
    this.download_id = downloadId;
    this.progress = { status: 'queuing' };
    this.postNow();
  }
  postNow() {
    if (this.timeout) { clearTimeout(this.timeout); this.timeout = 0; }
    post('download_progress', { download_id: this.download_id, progress: this.progress });
  }
  schedulePost() {
    if (this.timeout) return;
    this.timeout = setTimeout(() => { this.timeout = 0; this.postNow(); }, 500);
  }
  set_duration_in_s(s) {
    if (this.progress.status === 'downloading') { this.progress.output_duration_s = s; this.schedulePost(); }
  }
  add_bytes(n) {
    if (this.progress.status === 'downloading') this.progress.fetched_bytes_count += n;
    else if (this.progress.status === 'queuing') {
      this.progress = { status: 'downloading', percent: { is_known: true, value: 0 }, fetched_bytes_count: n, output_duration_s: 0 };
    }
    this.schedulePost();
  }
  dont_trust_percent() {
    if (this.progress.status === 'downloading' && this.progress.percent) {
      this.progress.percent.is_known = false;
      this.schedulePost();
    }
  }
  set_percent(p) {
    if (this.progress.status !== 'downloading' || !this.progress.percent) return;
    this.progress.percent = { is_known: true, value: Math.max(0, Math.min(100, p)) };
    this.schedulePost();
  }
}

/* ───────────────────── ending_reason 构造 ───────────────────── */
const E_USER_ABORT = () => ({ user_abort: true, e4XX_5XX_failure: false, other_failure: false, percentage_incomplete: false });
const E_INCOMPLETE = () => ({ user_abort: false, e4XX_5XX_failure: false, other_failure: false, percentage_incomplete: true });
const E_OTHER = (message) => ({ user_abort: false, e4XX_5XX_failure: false, percentage_incomplete: false, other_failure: true, message });

/* ───────────────────── 中止信号收集 ───────────────────── */
const controllers = new Map();
/* 同一 download_id 的暂停重派必须等旧 runDownload 完成 finally（关闭 OPFS 句柄）后再开始。 */
const activeRuns = new Map();
const pausedSet = new Set();

/* ───────────────────── libav 单例 ─────────────────────
   实测：LibAV 初始化较重，整个 worker 复用一份；ffmpeg 调用是串行的。
   ───────────────────────────────────────────────── */
let libavPromise = null;
/* ★ FF_INTERRUPT_STICKY（2026-10-08 实测修）：libav bundle 只暴露 4 个 ffmpeg API
   （ffmpeg_main / ffmpeg_interrupt / ffmpeg_get_out_time_ms / ffmpeg_get_total_size_bytes），
   **没有清除中断的接口** —— ffmpeg_interrupt() 是无参 C 函数，置的是 WASM 内部中断标志。
   于是「取消 / 暂停」跑过一次 ffmpeg_interrupt() 之后，标志一直留着，
   **下一次下载的 ffmpeg() 一开跑就被立刻打断**：
     取消后重下 → ffmpegMs 1ms、输出 0 字节 → SW 判 size_short got:0（面板点了没反应）
     暂停后点 ▶  → ffmpeg_throw [object Object] → badEnding → 任务被删、行退回空闲
   修法：调用过 ffmpeg_interrupt() 就把单例作废，下次 getLibav() 重新实例化
   （与下面 WASM_CRASH_RECOVERY 同一手法；代价是该次下载前多一次 LibAV 初始化，
    只发生在取消/暂停之后，频率低）。 */
let libavInterrupted = false;
function getLibav() {
  if (libavInterrupted) { libavInterrupted = false; libavPromise = null; }
  if (!libavPromise) libavPromise = LibAVFactory({ noworker: true });
  return libavPromise;
}
/* ★ WASM_CRASH_RECOVERY：libav 越界崩溃后实例已损坏（后续调用继续崩 / 永不 settle）。
   清空单例让下次 getLibav() 重新实例化，并上报（面板诊断可见）。 */
try {
  self.addEventListener('unhandledrejection', (e) => {
    const msg = String((e && e.reason && e.reason.message) || (e && e.reason) || '').slice(0, 120);
    if (/memory access out of bounds|Aborted|RuntimeError/i.test(msg)) {
      libavPromise = null;
      try { post('cf_worker_err', { kind: 'wasm_crash_reset', msg }); } catch (e) {}
    }
  });
} catch (e) {}

/** 哪些策略走 jsfetch 设备（决定 jsfetch_set_is_http 与超时调优） */
function isJsFetchStrategy(s) {
  return s === 'http_audio_video_one_source' || s === 'http_audio_video_one_source_jsfetch' ||
    s === 'http_audio_video_two_sources_jsfetch' || s === 'http_strip_audio_jsfetch' ||
    s === 'http_video_preview_jsfetch';
}

/* ═══════════════════════ 核心：跑一次 ffmpeg ═══════════════════════
   契约要点（实测自旧实现 U()）：
     · libav.onwrite 指向 OPFS 写入器
     · mkwriterdev(输出文件名) 让 ffmpeg 用自定义 writer 设备
     · ffmpeg(args) 是异步的，期间每 500ms 轮询：
         ffmpeg_get_total_size_bytes() → 已写字节
         ffmpeg_get_out_time_ms()      → 输出时间轴毫秒
     · 结束判定：输出 < 1000 字节算失败；有 duration 时完成度 <95% 算失败；
       有 size 时完成度 <90% 算失败
     · 中止：signal.abort → ffmpeg_interrupt()
   ═══════════════════════════════════════════════════════════════ */
/* ★ FFMPEG_MUTEX（用户：多行列表时下载中断。实测：连点两次下载 → libav 单例 WASM 被
   并发调用 → RuntimeError: memory access out of bounds @ wasm-function[5604] →
   worker 挂死、chrome.downloads 恒为空、行冻结在某个百分比）。
   注释一直写着「ffmpeg 调用是串行的」，但没有机制保证 —— 这里补真锁（Promise 链）。
   每段最多等 300s：前一个任务真死（崩溃后永不 settle）也不会永久堵链。 */
let _ffCur = null;
function runFfmpeg(...a) {
  const prev = _ffCur;
  _ffCur = (async () => {
    if (prev) {
      const _t0 = Date.now();
      try { await Promise.race([prev, new Promise((r) => setTimeout(r, 300000))]); } catch (e) {}
      const _w = Date.now() - _t0;
      if (_w > 500) { try { diag2('ffWait', _w + 'ms'); } catch (e) {} }
    }
    return _runFfmpegInner(...a);
  })();
  return _ffCur;
}
async function _runFfmpegInner(args, signal, outputFilename, tracker, ffmpegArgs) {
  const libav = await getLibav();
  const writer = new OpfsWriter();
  libav.onwrite = writer.onwrite.bind(writer);
  try { await libav.jsfetch_set_bypass_cache(args.cache === 'reload'); } catch (e) {}
  try { await libav.jsfetch_set_is_http(isJsFetchStrategy(args.strategy)); } catch (e) {}

  let interrupted = false;
  let running = false;
  const onAbort = async () => {
    if (!running) return;
    interrupted = true;
    /* FF_INTERRUPT_STICKY：置位复位标记 —— 中断标志无法清除，本次跑完必须换实例 */
    libavInterrupted = true;
    try { await libav.ffmpeg_interrupt(); } catch (e) {}
  };
  try { signal.addEventListener('abort', onAbort); } catch (e) {}

  const t = tracker || new Tracker(args.download_id);
  let lastBytes = 0, errText = null, exitCode = undefined, finalSize = 0;

  const poll = () => {
    setTimeout(async () => {
      try {
        const total = await libav.ffmpeg_get_total_size_bytes();
        t.add_bytes(total - lastBytes);
        lastBytes = total;
        const ms = await libav.ffmpeg_get_out_time_ms();
        /* ★ MUX_DEN_DBG：把 percent 的三个输入记下来。
           实测矛盾：已下载 11.4MB 却显示 14%（按 8.73GB 应 0.13%），
           而 1.35MB 时显示 0%（对）。同一下载两个口径 → 要知道谁不对。
           percent = 100 * out_time_ms / (args.duration * 1000)，所以看这三项即可。 */
        try {
          globalThis.__cfMuxDbg = {
            at: Date.now(),
            durationArg: (typeof args.duration === 'number' ? args.duration : String(args.duration)),
            sizeArg: (args.size === undefined ? null : Number(args.size) || 0),
            outTimeMs: Number(ms) || 0,
            outSizeBytes: Number(total) || 0,
            outMB: +(((Number(total) || 0) / 1048576).toFixed(2)),
            pctFromDuration: (typeof args.duration === 'number' && args.duration > 0)
              ? +(100 * (Number(ms) || 0) / (args.duration * 1000)).toFixed(2) : null,
            strategy: String(args.strategy || ''),
          };
        } catch (e) {}
        t.set_duration_in_s(ms / 1000);
        if (args.strategy === 'http_strip_audio_jsfetch') t.dont_trust_percent();
        else if (typeof args.duration === 'number' && args.duration > 0) t.set_percent(100 * ms / (args.duration * 1000));
        else if (args.size != null && args.size > 0) t.set_percent(100 * total / args.size);
        else t.dont_trust_percent();   // 两者都没有 → 百分比不可信（UI 显示为未知进度而不是瞎报）
      } catch (e) {}
      if (running) poll();
    }, 500);
  };

  await writer.open(outputFilename);
  let ffT0 = 0;
  try {
    await libav.mkwriterdev(outputFilename);
    running = true;
    poll();
    ffT0 = Date.now();
    /* ★ FF_WATCHDOG：WASM 崩溃/卡死时 ffmpeg() 可能永不 settle → 任务永久 pending
       （现象：行停在某个百分比再也不动）。240s 未结束 → 中断并失败返回。 */
    const _ffP = libav.ffmpeg(ffmpegArgs);
    let _ffTimer = null;
    exitCode = await Promise.race([
      _ffP,
      new Promise((r) => { _ffTimer = setTimeout(() => r('__ff_timeout__'), 240000); }),
    ]);
    if (_ffTimer) clearTimeout(_ffTimer);
    if (exitCode === '__ff_timeout__') {
      /* FF_INTERRUPT_STICKY：与 onAbort 同理 —— 中断过就必须换实例 */
      libavInterrupted = true;
      try { await libav.ffmpeg_interrupt(); } catch (e) {}
      try { post('cf_worker_err', { kind: 'ffmpeg_timeout', msg: '240000ms' }); } catch (e) {}
      return abortResult(E_OTHER('ffmpeg timeout 240s'));
    }
    diag2('ffmpegMs', String(Date.now() - ffT0) + 'ms args=' + ffmpegArgs.filter((x) => !String(x).startsWith('jsfetch:blob:')).slice(0, 4).join(' '));
  } catch (e) {
    errText = String(e);
  } finally {
    finalSize = await writer.close(outputFilename);
    running = false;
    try { signal.removeEventListener('abort', onAbort); } catch (e) {}
  }

  // 完成度判定
  /* 完成度判定：契约里只用 duration / size 两个来源（**不用 content_length**）。
     content_length 是输入媒体大小，ffmpeg 重封装后的输出通常更小，
     拿它当分母会把成功误判成 incomplete（实测 pct=74）。 */
  let pct = 100, completeShort = false;
  try {
    if (typeof args.duration === 'number' && args.duration > 0) {
      pct = 100 * (await libav.ffmpeg_get_out_time_ms()) / (args.duration * 1000);
      completeShort = pct < 95;                 // 有 duration 时低于 95% 视为不完整
    } else if (args.size != null && args.size > 0) {
      pct = 100 * (await libav.ffmpeg_get_total_size_bytes()) / args.size;
      completeShort = pct < 90;                 // 有 size 时低于 90% 视为不完整
    }
  } catch (e) {}

  const okResult = async (reason) => ({
    internal_filename: outputFilename,
    internal_bloburl: await toBlobUrl(args, outputFilename),
    download_id: args.download_id,
    aborted_no_partial: false,
    ending_reason: reason,
  });
  const abortResult = async (reason) => {
    await writer.remove(outputFilename);
    return { aborted_no_partial: true, download_id: args.download_id, ending_reason: reason };
  };

  /* 结束判定，严格照旧实现的分支顺序（extract: find-eof.mjs 提取所得）：
       interrupted            → de()           = {user_abort:true,…}   且 aborted_no_partial:true
       ffmpeg 抛异常 pct<=5%  → 删文件 + 错误
       完成度不足且 pct>=5%   → wt()           = {percentage_incomplete:true} 但仍交出文件
       exit code == 0         → **"end_of_file"（字符串！）** ← 成功标记
       exit code != 0         → 尽力给出 strerror，删文件
     ★ 成功时 ending_reason 是**字符串** "end_of_file"，不是对象。
       我最初统一返回对象，会和 SW / UI 的判断不一致（实测旧实现只有成功用字符串）。 */
  if (interrupted) return abortResult(E_USER_ABORT());

  if (errText) {
    post('cf_worker_err', { kind: 'ffmpeg_throw', msg: errText.slice(0, 200), pct: Math.round(pct) });
    if (pct <= 5) return abortResult(E_OTHER('Unknown libav error: ' + errText));
    return okResult(E_INCOMPLETE());          // 有产出但不完整 → 仍交出文件
  }
  if (finalSize < 1000) {
    post('cf_worker_err', { kind: 'size_short', got: finalSize, exp: args.content_length || null });
    return abortResult(E_OTHER('Expected larger size, but only got ' + finalSize + ' bytes'));
  }
  if (completeShort) {
    post('cf_worker_err', { kind: 'incomplete', pct: Math.round(pct), exit: String(exitCode) });
    return okResult(E_INCOMPLETE());
  }
  if (exitCode === 0 || exitCode === undefined) {
    return okResult('end_of_file');           // ★ 成功：字符串标记
  }
  post('cf_worker_err', { kind: 'exit_code', exit: String(exitCode) });
  return abortResult(E_OTHER('ffmpeg exit code ' + exitCode));
}

/* ═══════════ HLS 并行预取（修 3 倍性能回归的关键） ═══════════
   背景：让 ffmpeg 直接用 `-f hls -i jsfetch:<清单URL>` 能吃下 HLS，但**慢约 3 倍**
   （TED 238.9s vs 旧实现 72–83s / vimeo 134.1s）。实测吞吐 0.8–0.9 MB/s vs 2.4 MB/s
   —— 瓶颈是 ffmpeg 的 hls demuxer 偏串行，而 libav 暴露的 jsfetch_* 里
   **没有并发相关的开关**（只有超时/重试/缓存 5 个），所以无法从 ffmpeg 侧调优。

   做法（比上游那套简单得多，但拿到同样的并发）：
     ① 解析媒体清单 → 分片 URL（含 #EXT-X-MAP 的 init 段）
     ② **滑窗并发抓取**，边抓边按序写进同一个 OPFS 文件（内存有界，不整段堆内存）
     ③ createObjectURL(OPFS 文件) → ffmpeg 用 -i jsfetch:<blobURL> 重封装
   这条「OPFS → blob URL → jsfetch」的路子是从旧实现的 vi() 里确认的：
     let u = URL.createObjectURL(await (await dir.getFileHandle(e)).getFile());
     p.push("-i", `jsfetch:${u}`);
   ═══════════════════════════════════════════════════════════ */

/** 解析媒体播放列表 → { init: {url}|null, segs: [{url, duration_s}] } */
function parseMediaPlaylist(text, baseUrl) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    return { error: 'this is a MASTER playlist, not a media playlist' };
  }
  let init = null;
  const segs = [];
  for (const ln of lines) {
    if (ln.startsWith('#EXT-X-MAP:')) {
      const m = /URI="([^"]+)"/.exec(ln);
      if (m) { try { init = { url: new URL(m[1], baseUrl).href }; } catch (e) {} }
      continue;
    }
    if (ln.startsWith('#EXT-X-KEY:')) {
      if (/METHOD=AES-128/i.test(ln)) {
        return { error: 'encrypted HLS (AES-128) not supported yet' };
      }
      continue;
    }
    if (ln.startsWith('#')) continue;
    try { segs.push({ url: new URL(ln, baseUrl).href }); } catch (e) {}
  }
  return { init, segs };
}

/** 单段抓取：带每段超时 + 重试。
    实测教训：并发提到 12 时 TED 的预取会卡死 300s 且没有任何日志（CDN 限流），
    没有分段超时的话一个卡住的请求就会拖死整条预取。 */
/* 计时累加器：用来把「抓取」与「OPFS 写入」拆开看（实测 ffmpeg 只占 1.4%，
   但抓取到底慢在哪、是不是写入阻塞，需要分离测量） */
let __fetchMs = 0, __writeMs = 0, __fetchBytes = 0;
async function fetchBufRetry(url, headers, signal, attempts, timeoutMs) {
  const __t0 = Date.now();
  try { return await fetchBufRetryInner(url, headers, signal, attempts, timeoutMs); }
  finally { __fetchMs += Date.now() - __t0; }
}
async function fetchBufRetryInner(url, headers, signal, attempts, timeoutMs) {
  const tries = attempts || 3;
  const to = timeoutMs || 30000;
  let last = null;
  for (let i = 0; i < tries; i++) {
    let sig = signal;
    try { sig = AbortSignal.any([signal, AbortSignal.timeout(to)]); } catch (e) { sig = signal; }
    try {
      const r = await fetch(url, { headers, signal: sig, cache: 'default' });
      if (r.ok) return new Uint8Array(await r.arrayBuffer());
      last = new Error('HTTP ' + r.status);
      if (r.status === 404 || r.status === 416) { last.retryable = false; throw last; }
    } catch (e) {
      last = e;
      if ((signal && signal.aborted) || e.retryable === false) throw e;
    }
    if (i + 1 < tries) await new Promise((res) => setTimeout(res, 400 * (i + 1)));
  }
  throw last || new Error('fetch failed');
}
/** 兼容旧调用点 */
async function fetchBuf(url, headers, signal) { return fetchBufRetry(url, headers, signal); }

/**
 * 并行把 HLS 分片拼成一个 OPFS 文件，返回 { blobUrl, fileName, bytes }。
 * 滑窗并发 + 按序落盘：任意时刻内存里最多约 (并发数 + 1) 个分片。
 */
function withTimeoutSignal(signal, timeoutMs) {
  try { return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs); }
  catch (e) { return signal; }
}

async function hlsPlaylistKey(playlistUrl, init, segs) {
  try {
    const input = JSON.stringify({ playlistUrl: String(playlistUrl), init: init && init.url || '', segments: segs.map((s) => String(s && s.url || '')) });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { return ''; }
}

async function readHlsCheckpoint(dir, fh, fileName, playlistKey, segmentCount) {
  if (!playlistKey) return null;
  try {
    const metaHandle = await dir.getFileHandle(fileName + '.meta');
    const meta = JSON.parse(await (await metaHandle.getFile()).text());
    const seg = Number(meta.seg), bytes = Number(meta.bytes);
    if (meta.version !== 1 || meta.playlistKey !== playlistKey
      || !Number.isSafeInteger(seg) || seg < 1 || seg > segmentCount
      || !Number.isSafeInteger(bytes) || bytes < 1) return null;
    const file = await fh.getFile();
    if (file.size < bytes) return null;
    return { seg, bytes };
  } catch (e) { return null; }
}

async function persistHlsCheckpoint(dir, fileName, playlistKey, seg, bytes) {
  if (!playlistKey || !Number.isSafeInteger(seg) || seg < 1 || !Number.isSafeInteger(bytes) || bytes < 1) return false;
  const metaHandle = await dir.getFileHandle(fileName + '.meta', { create: true });
  const metaWriter = await metaHandle.createSyncAccessHandle();
  try {
    const data = new TextEncoder().encode(JSON.stringify({ version: 1, playlistKey, seg, bytes }));
    await metaWriter.truncate(0);
    await metaWriter.write(data, { at: 0 });
    await metaWriter.flush();
  } finally { try { await metaWriter.close(); } catch (e) {} }
  return true;
}

async function prefetchHlsToBlob(playlistUrl, headers, signal, tracker, fileName, concurrency) {
  const track = String(fileName).endsWith('_v.tmp') ? 'video' : 'audio';
  diag2('hlsPlaylistFetchStart', track);
  const r = await fetch(playlistUrl, { headers, signal: withTimeoutSignal(signal, 15000), cache: 'default' });
  diag2('hlsPlaylistFetchDone', track + ' status=' + r.status);
  if (!r.ok) throw new Error('playlist HTTP ' + r.status);
  const parsed = parseMediaPlaylist(await r.text(), playlistUrl);
  if (parsed.error) throw new Error(parsed.error);
  const { init, segs } = parsed;
  diag2('hlsPlaylistParsed', track + ' segments=' + segs.length + ' init=' + (init ? '1' : '0'));
  if (!segs.length) throw new Error('playlist has no segments');

  const dir = await navigator.storage.getDirectory();
  const fh = await dir.getFileHandle(fileName, { create: true });
  const playlistKey = await hlsPlaylistKey(playlistUrl, init, segs);
  const checkpoint = await readHlsCheckpoint(dir, fh, fileName, playlistKey, segs.length);
  const wh = await fh.createSyncAccessHandle();
  diag2('hlsOpfsReady', track);
  let offset = checkpoint ? checkpoint.bytes : 0;
  if (checkpoint) {
    wh.truncate(checkpoint.bytes);
    diag2('hlsResume', track + ' seg=' + checkpoint.seg + ' bytes=' + checkpoint.bytes);
    if (tracker) tracker.add_bytes(checkpoint.bytes);
  } else {
    try { wh.truncate(0); } catch (e) {}
    try { await dir.removeEntry(fileName + '.meta'); } catch (e) {}
  }
  let nextWrite = checkpoint ? checkpoint.seg : 0;
  let committedSeg = nextWrite;
  let committedBytes = offset;
  /* SKIP_WRITE：只抓不写的对照模式（用 postMessage 打开），
     用来判断「慢」是网络侧还是写入侧。 */
  const SKIP_WRITE = !!globalThis.__cfSkipWrite;
  const writeChunk = async (buf) => {
    const n = buf ? buf.length : 0;
    if (buf && buf.length && !SKIP_WRITE) {
      const w0 = Date.now();
      await wh.write(buf, { at: offset });
      __writeMs += Date.now() - w0;
      offset += buf.length;
    } else if (buf && buf.length) {
      offset += buf.length;                       // 只记账不落盘
    }
    __fetchBytes += n;
    if (tracker) tracker.add_bytes(n);
  };

  /* HLS_SPEEDUP：攒批落盘。
     原来「一个分片一次 write()」—— createSyncAccessHandle 的写会**同步阻塞** worker 线程，
     每个在途 fetch 的回调都得排在写盘后面。实测印证：并发 2 最快、8 最慢（8 个回调查在写盘后）。
     改成攒够 WRITE_BATCH 字节（或流结束）写一次，阻塞次数降一个数量级。
     攒批只在**按序**写出时做，字节顺序不变，合并逻辑无需改动。 */
  const WRITE_BATCH = 4 * 1024 * 1024;
  let _pending = [];
  let _pendingBytes = 0;
  const _concat = (bufs, total) => {
    if (bufs.length === 1) return bufs[0];
    const out = new Uint8Array(total);
    let o = 0;
    for (const b of bufs) { out.set(b, o); o += b.length; }
    return out;
  };
  const _flushWrite = async () => {
    if (!_pending.length) return;
    const bufs = _pending, total = _pendingBytes;
    _pending = [];
    _pendingBytes = 0;
    await writeChunk(_concat(bufs, total));
    committedSeg = nextWrite;
    committedBytes = offset;
  };
  try {
    if (init && !checkpoint) await writeChunk(await fetchBufRetryInner(init.url, headers, signal, 3, 30000));
    /* 滑窗并发：下标 nextFetch 负责派发，nextWrite 负责按序落盘。
       done 里缓存已下载但还没轮到的分片，写完后立即释放。 */
    const done = new Map();
    let nextFetch = checkpoint ? checkpoint.seg : 0;
    let failure = null;
    const inFlight = new Set();
    const n = segs.length;
    const maxPar = Math.max(1, Math.min(16, concurrency || 6));
    let lastCheckpointOffset = offset, lastCheckpointAt = Date.now();
    await new Promise((resolve, reject) => {
      let pumping = false, pumpQueued = false, pumpAgain = false, settled = false;
      const schedulePump = () => {
        if (settled) return;
        if (pumping) { pumpAgain = true; return; }
        if (pumpQueued) return;
        pumpQueued = true;
        setTimeout(() => { pumpQueued = false; pump(); }, 0);
      };
      const pump = () => {
        if (settled) return;
        if (failure) { settled = true; reject(failure); return; }
        if (pumping) { pumpAgain = true; return; }
        pumping = true;
        while (nextFetch < n && inFlight.size < maxPar) {
          const idx = nextFetch++;
          const p = (async () => {
            try {
              const b = await fetchBufRetryInner(segs[idx].url, headers, signal, 3, 30000);
              done.set(idx, b);
            } catch (e) { failure = failure || e; }
            finally { inFlight.delete(p); schedulePump(); }
          })();
          inFlight.add(p);
        }
        // 按序落盘
        (async () => {
          try {
            /* HLS_SPEEDUP：攒批写出；写完一批再判终止 */
            while (done.has(nextWrite)) {
              const b = done.get(nextWrite);
              done.delete(nextWrite);
              _pending.push(b);
              _pendingBytes += b.length;
              nextWrite++;
              if (_pendingBytes >= WRITE_BATCH) await _flushWrite();
            }
            await _flushWrite();
            /* HLS_RESUME：节流写检查点（每 8MB 或每 2 秒，避免每批都开一次 access handle） */
            try {
              if (playlistKey && (committedBytes - lastCheckpointOffset >= 8 * 1024 * 1024 || Date.now() - lastCheckpointAt > 2000)) {
                await persistHlsCheckpoint(dir, fileName, playlistKey, committedSeg, committedBytes);
                lastCheckpointOffset = committedBytes;
                lastCheckpointAt = Date.now();
              }
            } catch (e) { /* 检查点写失败不影响下载本身 */ }
            if (failure) { settled = true; reject(failure); return; }
            if (nextWrite >= n && inFlight.size === 0 && nextFetch >= n) { settled = true; resolve(); return; }
          } catch (e) { settled = true; reject(e); return; }
          finally {
            pumping = false;
            const shouldPump = pumpAgain || failure || done.has(nextWrite) || (nextFetch < n && inFlight.size < maxPar);
            pumpAgain = false;
            if (shouldPump) schedulePump();
          }
        })();
      };
      pump();
    });
  } finally {
    /* PAUSE_CHECKPOINT_FLUSH：保存最后一个完整写入的分片。
       周期检查点还没到 8MB/2 秒时也能从暂停点续传；未按序写完的在途分片不计入检查点。 */
    if (signal && signal.aborted && !SKIP_WRITE && committedSeg > 0 && committedBytes > 0) {
      try {
        await persistHlsCheckpoint(dir, fileName, playlistKey, committedSeg, committedBytes);
        diag2('hlsPauseCheckpoint', track + ' seg=' + committedSeg + ' bytes=' + committedBytes);
      } catch (e) { diag2('hlsPauseCheckpointFail', track + ' ' + String(e && e.message || e).slice(0, 100)); }
    }
    try { await wh.close(); } catch (e) {}
  }
  const blobUrl = URL.createObjectURL(await fh.getFile());
  diag2('prefetchTiming', 'fetch=' + __fetchMs + 'ms write=' + __writeMs + 'ms '
    + 'bytes=' + Math.round(__fetchBytes / 1048576) + 'MB '
    + 'fetchMBps=' + (__fetchBytes / 1048576 / (__fetchMs / 1000)).toFixed(2) + ' '
    + 'skipWrite=' + (SKIP_WRITE ? 1 : 0));
  /* HLS_RESUME：下完了 → 检查点作废，避免下次误判成可续传 */
  try { await dir.removeEntry(fileName + '.meta'); } catch (e) {}
  return { blobUrl, fileName, bytes: offset, count: segs.length };
}

/* ═══════════════════════ 策略实现（按 ffmpeg 参数契约拼参数） ═══════════════════════ */
const STRATEGIES = {
  /* 单源直链：一路 jsfetch 输入，流拷贝 */
  'http_audio_video_one_source_jsfetch': (t, out) => ([
    '-analyzeduration', '10M', '-i', 'jsfetch:' + t.url,
    '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  /* 双源直链：视频 + 音频两路 jsfetch，各取一条流合并 */
  'http_audio_video_two_sources_jsfetch': (t, out) => ([
    '-analyzeduration', '10M', '-i', 'jsfetch:' + t.url, '-i', 'jsfetch:' + t.url_audio,
    '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0?', '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  /* 抽音频为 mp3 */
  'http_strip_audio_jsfetch': (t, out) => ([
    '-analyzeduration', '10M', '-i', 'jsfetch:' + t.url,
    '-map', '0:a:0', '-af', 'aresample', '-c:a', 'libmp3lame',
    '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  /* 预览：只取开头 5 秒 */
  'http_video_preview_jsfetch': (t, out) => ([
    '-analyzeduration', '1M', '-ss', '0', '-i', 'jsfetch:' + t.url,
    '-t', '5', '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  /* DASH 抽音频 */
  'mpd_audio_only': (t, out) => {
    const map = (t.audio_track_id != null) ? ['-map', '0:m:id:' + t.audio_track_id] : ['-map', '0:a:0?'];
    const meta = t.audio_language ? ['-metadata:s:a:0', 'language=' + t.audio_language] : [];
    return ['-analyzeduration', '10M', '-f', 'dash', '-i', 'jsfetch:' + t.url,
      ...map, '-c:a', 'libmp3lame', ...meta, '-avoid_negative_ts', 'make_zero', '-y', out];
  },
  /* DASH 预览 */
  'mpd_video_preview': (t, out) => ([
    '-analyzeduration', '1M', '-f', 'dash',
    '-mpd_video_idx', String(t.entry != null ? t.entry : 0), '-mpd_audio_idx', '0',
    '-i', 'jsfetch:' + t.url, '-an', '-t', '3', '-c', 'copy',
    '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
};

/* ═══════════ 其余 10 个策略：统一走 ffmpeg ═══════════
   ★ 设计取舍（本轮最关键的判断）：
     上游对 m3u8_* 走的是**自写的 JS 分片管线**（oe 取清单 → ve 并发抓分片 → 自己封装），
     但它的 ffmpeg 版 HLS 参数**其实已经写好摆在文件里没用**
     （Si / Ti / Di 三个函数，未被策略分派引用 —— 见 extract-hls-path.mjs）。
     既然 ffmpeg 自带 hls/dash demuxer，而我们已有 jsfetch 设备（带请求头、带重试），
     新实现让**全部 16 个策略统一走 ffmpeg**：
       · 省掉一整套分片管线（清单解析 / AES 解密 / 字节范围 / 密钥获取）
       · 行为更可预测（同一套输入输出约定）
       · 代价：依赖 ffmpeg 的 hls demuxer；加密流若 ffmpeg 处理不了会失败，
         这类站点届时单独补 JS 管线，而不是一开始就写两套。
     ═════════════════════════════════════════════════════ */
Object.assign(STRATEGIES, {
  'm3u8_audio_only': (t, out) => ([
    '-analyzeduration', '10M', '-f', 'hls', '-i', 'jsfetch:' + t.url,
    '-c:a', 'libmp3lame', '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  'm3u8_audio_video_one_source': (t, out) => ([
    '-analyzeduration', '10M', '-f', 'hls', '-i', 'jsfetch:' + t.url,
    '-c:v', 'copy', '-c:a', 'copy', '-map', '0:v:0?', '-map', '0:a:0?',
    '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  /* 双源：交给 runHlsTwoSources 走「并行预取 + blob URL」，不走 ffmpeg 的 hls demuxer */
  'm3u8_audio_video_two_sources': null,
  'youtube_audio_video_two_sources': null,
  'm3u8_video_preview': (t, out) => ([
    '-analyzeduration', '1M', '-f', 'hls', '-i', 'jsfetch:' + t.url,
    '-t', '5', '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  'http_audio_video_one_source': (t, out) => ([
    '-analyzeduration', '10M', '-i', 'jsfetch:' + t.url,
    '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  'mpd_audio_video_one_source': (t, out) => {
    const sub = t.subtitles
      ? ['-i', 'jsfetch:' + t.subtitles.url, '-map', '1:s:0?', '-c:s', (t.muxer === 'mp4' ? 'mov_text' : 'copy')]
      : [];
    const meta = t.audio_language ? ['-metadata:s:a:0', 'language=' + t.audio_language] : [];
    return ['-analyzeduration', '10M', '-f', 'dash', '-i', 'jsfetch:' + t.url,
      ...sub, '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy',
      ...meta, '-avoid_negative_ts', 'make_zero', '-y', out];
  },
  'youtube_audio_only': (t, out) => ([
    '-analyzeduration', '10M', '-i', 'jsfetch:' + t.url,
    '-map', '0:a:0?', '-c:a', 'libmp3lame', '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  'youtube_audio_video_one_source': (t, out) => ([
    '-analyzeduration', '10M', '-i', 'jsfetch:' + t.url,
    '-c:v', 'copy', '-c:a', 'copy', '-map', '0:v:0?', '-map', '0:a:0?',
    '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  'youtube_audio_video_two_sources': (t, out) => ([
    '-analyzeduration', '10M', '-i', 'jsfetch:' + t.url,
    '-i', 'jsfetch:' + t.url_audio,
    '-c:v', 'copy', '-c:a', 'copy', '-map', '0:v:0', '-map', '1:a:0?',
    '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
  'youtube_video_preview': (t, out) => ([
    '-analyzeduration', '1M', '-i', 'jsfetch:' + t.url,
    '-t', '5', '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', out,
  ]),
});
const TODO_STRATEGIES = [];   // 16/16 已覆盖

/** 并发度：读 SW 侧的 cf_yt_par 设置（1–16），缺省 2（DEFAULT_PAR_MEASURED，注释原写 6 是旧文档残留）。 */
async function getConcurrency() {
  /* 运行时覆盖（只用于对照实验）：cf_set_flags 设的 __cfFetchPar 优先 */
  const ov = Number(globalThis.__cfFetchPar);
  if (Number.isFinite(ov) && ov >= 1 && ov <= 32) return ov;
  try {
    const o = await chrome.storage.local.get('cf_yt_par');
    const v = o && o.cf_yt_par;
    if (typeof v === 'number' && v >= 1 && v <= 16) return Math.floor(v);
  } catch (e) {}
  return 2;    // DEFAULT_PAR_MEASURED：实测 2 路最快（中位 19.1MB/s vs 1 路 11.4、4 路 9.2、8 路 11.0）；12 路会触发 CDN 限流
}


/** 把「直链流」Range 并行抓进一个 OPFS 文件，返回 { blobUrl, fileName, bytes }。
    与 prefetchHlsToBlob 的区别：不走清单解析，直接对 URL 做分片内 Range 并行。 */
async function prefetchDirectToBlob(url, headers, signal, tracker, fileName, par, rangesPer) {
  const dir = await navigator.storage.getDirectory();
  const fh = await dir.getFileHandle(fileName, { create: true });
  const wh = await fh.createSyncAccessHandle();
  /* ★ DIRECT_RESUME：断点续传 —— 临时文件里已有的字节直接复用。
     用户报「YouTube 断点续传不生效」；实测 YouTube 走的是**直连**路径
     （诊断 w:prefetchDirect / w:prefetchDirectAll），而这条路径原来固定 offset=0、
     从第一字节重抓，临时文件里下好的部分被原样覆盖一遍，等于重下。
     临时文件名含 download_id，而「继续」正是用同一个 id 重发，
     所以文件里有多少字节就是已经下好的字节数（getSize 直接给）。 */
  let offset = 0;
  try { offset = Number(wh.getSize()) || 0; } catch (e) { offset = 0; }
  if (offset > 0) diag2('directResume', '断点命中 已有 ' + Math.round(offset / 1048576) + 'MB');
  try {
    const t0 = Date.now();
    /* 边下边报（见文件头 RANGED_PROGRESS 注释）。已经报过的字节要扣掉，
       否则最后那次 add_bytes(buf.length) 会重复累加、进度直接爆表。 */
    let reported = 0;
    /* ★ DIRECT_PAR_FIX：直链路径原来用的是 `rangesPer`（= __cfRanges || 8，
       而 __cfRanges 全项目**没有任何地方设置** → 恒为 8），把传进来的 `par` 丢在一边。
       实测证据：设 cf_yt_par=1，worker 仍打印 `prefetchDirect 0MB 3138ms par=8` ——
       面板里那个「并发连接」下拉对**直链媒体完全无效**（TikTok/抖音/w3schools 都走这条路）。
       现在改为用 par（面板设置），rangesPer 只作为兜底。
       注：视频与音频是 Promise.all 并行跑的两个 job，所以实际连接数 ≈ 2 × par。 */
    const _par = Math.max(1, Math.min(16, Number(par) || Number(rangesPer) || 1));
    const buf = await fetchBufRanged(url, headers, signal, _par, (n) => {
      reported += n;
      if (tracker) tracker.add_bytes(n);
    }, offset);
    await wh.write(buf, { at: offset });
    offset += buf.length;   /* DIRECT_RESUME：累加而非覆盖 */
    if (tracker && reported < buf.length) tracker.add_bytes(buf.length - reported);
    diag2('prefetchDirect', Math.round(buf.length / 1048576) + 'MB ' + (Date.now() - t0) + 'ms par=' + _par);
  } finally {
    try { await wh.close(); } catch (e) {}
  }
  const blobUrl = URL.createObjectURL(await fh.getFile());
  return { blobUrl, fileName, bytes: offset, count: 1 };
}

/**
 * 直链双源：video + audio 各自 Range 并行抓取 → ffmpeg 从 blob URL 重封装。
 * 用于 youtube_* 与 http_audio_video_two_sources_jsfetch 这类被限速的单流。
 */
async function runDirectTwoSources(args, signal) {
  const out = String(args.download_id) + '.' + String(args.muxer || args.extension || 'mp4');
  const par = await getConcurrency();
  /* ★ 必须是 >1 才会走 Range 并行路径（fetchBufMaybeRanged 的开关） */
  const rangesPer = Number(globalThis.__cfRanges) || 8;
  __rangePer = rangesPer;
  const tmpV = args.download_id + '_v.tmp';
  const tmpA = args.download_id + '_a.tmp';
  let vBlob = null, aBlob = null;
  try {
    const tracker = new Tracker(args.download_id);
    const hasAudio = !!args.url_audio;
    const t0 = Date.now();
    const jobs = [prefetchDirectToBlob(args.url, args.headers, signal, tracker, tmpV, par, rangesPer)];
    if (hasAudio) jobs.push(prefetchDirectToBlob(args.url_audio, args.headers, signal, tracker, tmpA, par, rangesPer));
    const got = await Promise.all(jobs);
    vBlob = got[0];
    aBlob = hasAudio ? got[1] : null;
    diag2('prefetchDirectAll', (Date.now() - t0) + 'ms V=' + Math.round(vBlob.bytes / 1048576) + 'MB' + (aBlob ? ' A=' + Math.round(aBlob.bytes / 1048576) + 'MB' : ''));

    const ff = ['-analyzeduration', '10M', '-i', 'jsfetch:' + vBlob.blobUrl];
    if (aBlob) ff.push('-i', 'jsfetch:' + aBlob.blobUrl);
    ff.push('-c:v', 'copy', '-c:a', 'copy', '-map', '0:v:0');
    ff.push('-map', aBlob ? '1:a:0?' : '0:a:0?');
    if (aBlob && args.audio_language) ff.push('-metadata:s:a:0', 'language=' + args.audio_language);
    ff.push('-avoid_negative_ts', 'make_zero', '-y', out);
    return await runFfmpeg(args, signal, out, tracker, ff);
  } finally {
    try { if (vBlob) URL.revokeObjectURL(vBlob.blobUrl); } catch (e) {}
    try { if (aBlob) URL.revokeObjectURL(aBlob.blobUrl); } catch (e) {}
    /* ★ KEEP_TEMP_ON_PAUSE：**暂停时不要删临时文件**，否则断点续传没有数据可续。
       实测（列 OPFS）：暂停前有 _v.tmp / _a.tmp / 输出文件三个，
       暂停后 OPFS 直接变成**空** —— 是这里的 finally 在 abort 时也照删，
       于是「继续」只能从头下（用户报的「断点续传不生效」）。
       只有非暂停（正常完成 / 用户取消）才清理。 */
    const _keepTmp = pausedSet.has(args.download_id);
    if (!_keepTmp) {
      try { const d = await navigator.storage.getDirectory(); await d.removeEntry(tmpV); } catch (e) {}
      try { const d = await navigator.storage.getDirectory(); await d.removeEntry(tmpA); } catch (e) {}
    }
  }
}

/**
 * 双源 HLS：并行预取视频与音频到 OPFS → 用 blob URL 交给 ffmpeg 重封装。
 * 这条路是为了修「ffmpeg 的 hls demuxer 串行导致慢 3 倍」。
 */
/* ★ YT_PARALLEL_ONE_SOURCE（2026-10-12）：单源策略的 Range 并行预取。
   为什么需要：ffmpeg 的 jsfetch **不读 cf_yt_par**（本文件 L944 注释），
   所以 youtube_*_one_source / audio_only / video_preview 这些单源策略是**单连接**，
   YouTube 会把单连接压到 0.03 MB/s（L212 实测；Range 4–16 路 0.87，约 30 倍）。
   竞品 ext-ytt 的做法就是在页面里跑 16 路 Range 并行（content.js YTT_HQ_PARALLEL）。
   这里复用本仓库既有能力：prefetchDirectToBlob + 「blob URL 喂 ffmpeg」。
   只替换 ffArgs 里的输入 URL，**保留策略自身全部参数**；失败原样回退。 */
async function runOneSourceParallel(args, signal, ffArgs, out) {
  const par = await getConcurrency();
  if (!(par > 1)) return null;                       /* 1 路等价单连接，不必绕 */
  const rangesPer = Number(globalThis.__cfRanges) || 8;
  __rangePer = rangesPer;
  const tmp = String(args.download_id) + '_s.tmp';
  const tracker = new Tracker(args.download_id);
  let b = null;
  try {
    const t0 = Date.now();
    b = await prefetchDirectToBlob(args.url, args.headers, signal, tracker, tmp, par, rangesPer);
    diag2('prefetchOneSource', (Date.now() - t0) + 'ms ' + Math.round(b.bytes / 1048576) + 'MB par=' + par + ' rangesPer=' + rangesPer);
    const ff = ffArgs.map((x) => (x === 'jsfetch:' + args.url ? 'jsfetch:' + b.blobUrl : x));
    return await runFfmpeg(args, signal, out, tracker, ff);
  } catch (e) {
    diag2('prefetchOneSourceFail', String(e && e.message || e).slice(0, 120));
    return null;                                     /* 回退：调用方用原 ffArgs 走 jsfetch */
  } finally {
    try { if (b) URL.revokeObjectURL(b.blobUrl); } catch (e) {}
  }
}
async function runHlsTwoSources(args, signal) {
  const out = String(args.download_id) + '.' + String(args.muxer || args.extension || 'mp4');
  diag2('hlsTwoSourcesStart', 'enter');
  const par = await getConcurrency();
  diag2('hlsConcurrency', 'par=' + par);
  const tmpV = args.download_id + '_v.tmp';
  const tmpA = args.download_id + '_a.tmp';
  let vBlob = null, aBlob = null;
  try {
    const tracker = new Tracker(args.download_id);
    const t0 = Date.now();
    vBlob = await prefetchHlsToBlob(args.url, args.headers, signal, tracker, tmpV, par);   /* ★ 进度条：tracker 必须传（曾传 null → fetched 恒 0 → 面板全程 Starting…） */
    diag2('prefetchVideo', vBlob.count + ' 段 ' + Math.round(vBlob.bytes / 1048576) + 'MB ' + (Date.now() - t0) + 'ms');
    const hasAudio = !!args.url_audio;
    if (hasAudio) {
      const t1 = Date.now();
      aBlob = await prefetchHlsToBlob(args.url_audio, args.headers, signal, tracker, tmpA, par);
      diag2('prefetchAudio', aBlob.count + ' 段 ' + Math.round(aBlob.bytes / 1048576) + 'MB ' + (Date.now() - t1) + 'ms');
    }
    const ff = ['-analyzeduration', '10M', '-i', 'jsfetch:' + vBlob.blobUrl];
    if (aBlob) ff.push('-i', 'jsfetch:' + aBlob.blobUrl);
    ff.push('-c:v', 'copy', '-c:a', 'copy', '-map', '0:v:0');
    ff.push('-map', aBlob ? '1:a:0?' : '0:a:0?');
    if (aBlob && args.audio_language) ff.push('-metadata:s:a:0', 'language=' + args.audio_language);
    ff.push('-avoid_negative_ts', 'make_zero', '-y', out);
    const result = await runFfmpeg(args, signal, out, tracker, ff);
    pausedSet.delete(args.download_id);
    return result;
  } finally {
    /* 收尾：撤销 blob URL + 删 OPFS 临时文件。
       不做的话 OPFS 会一直堆着这些 tmp（用户在 OPFS 里看不到，但会占配额）。 */
    try { if (vBlob) URL.revokeObjectURL(vBlob.blobUrl); } catch (e) {}
    try { if (aBlob) URL.revokeObjectURL(aBlob.blobUrl); } catch (e) {}
    /* ★ KEEP_TEMP_ON_PAUSE：**暂停时不要删临时文件**，否则断点续传没有数据可续。
       实测（列 OPFS）：暂停前有 _v.tmp / _a.tmp / 输出文件三个，
       暂停后 OPFS 直接变成**空** —— 是这里的 finally 在 abort 时也照删，
       于是「继续」只能从头下（用户报的「断点续传不生效」）。
       只有非暂停（正常完成 / 用户取消）才清理。 */
    const _keepTmp = pausedSet.has(args.download_id) && !!(signal && signal.aborted);
    if (!_keepTmp) {
      pausedSet.delete(args.download_id);
      try { const d = await navigator.storage.getDirectory(); await d.removeEntry(tmpV); } catch (e) {}
      try { const d = await navigator.storage.getDirectory(); await d.removeEntry(tmpA); } catch (e) {}
      try { const d = await navigator.storage.getDirectory(); await d.removeEntry(tmpV + '.meta'); } catch (e) {}
      try { const d = await navigator.storage.getDirectory(); await d.removeEntry(tmpA + '.meta'); } catch (e) {}
    }
  }
}

/** 单次下载的主入口（对应旧实现的 Mo()） */
async function runDownload(args, signal) {
  const strategy = String(args.strategy || '');
  post('cf_strategy', {
    strategy, willUseJs: !!args.will_use_jsfetch, muxer: String(args.muxer || ''),
    ext: String(args.extension || ''), isYoutube: !!args.is_youtube,
    url: String(args.url || '').slice(0, 110), urlAudio: String(args.url_audio || '').slice(0, 90),
  });

  /* 显式标成 null 的策略 = 走专用的预取路径（不走 ffmpeg 直吃 HLS） */
  if (strategy === 'm3u8_audio_video_two_sources') return await runHlsTwoSources(args, signal);
  /* ROUTED-RANGED：youtube_* 与 http 双源走 Range 并行。
     依据：实测单连接被 YouTube 压到 0.03 MB/s，Range 4–16 路 0.87 MB/s（约 30 倍）。
     之前失败的真因是 fetchBufRanged 定义**整段没落盘**（调用处 ReferenceError），
     不是 YouTube 这条路走不通 —— 已补上并校验。 */
  if (strategy === 'youtube_audio_video_two_sources' || strategy === 'http_audio_video_two_sources_jsfetch') {
    return await runDirectTwoSources(args, signal);
  }
  const fn = STRATEGIES[strategy];
  if (!fn) {
    const why = TODO_STRATEGIES.includes(strategy) ? '策略尚未实现（自研 worker v2 的待办项）' : '未知策略';
    post('download_error', { download_id: args.download_id, error: { other_failure: true, message: why + ': ' + strategy } });
    return null;
  }
  const out = String(args.download_id) + '.' + String(args.muxer || args.extension || 'mp4');
  const ffArgs = fn(args, out);
  post('cf_shape', { strategyJson: JSON.stringify(args.strategy), topKeys: Object.keys(args).slice(0, 22).join(',') });
  /* ★ YT_PARALLEL_ONE_SOURCE（2026-10-12）：单源 YouTube 策略改走 **Range 并行**。
     原因：这些策略原本 `-i jsfetch:<url>` 是**单连接**，而 ffmpeg 的 jsfetch 不读 cf_yt_par
     （L944 注释）→ 并发设置对它们无效 → 被 YouTube 压到 0.03 MB/s（L212 实测 30 倍差距）。
     抓取失败会返回 null → 原样回退到下面的 jsfetch 单连接路径，失败语义不变。 */
  /* ★ 收窄（2026-10-12 实测）：只对 **YouTube 的 URL** 生效。
     原来条件里含 http_audio_video_one_source → 本地测试页与其它站点也被改了路径，
     回归 e2e「已下载行沉到最底部」失败（idx:0, last:7）→ 优化不该动别的站。
     判据用**媒体 URL 的 host**（googlevideo/youtube）而不是策略名 —— 更准。 */
  const _ytHost = /(^|\.)(googlevideo\.com|youtube\.com|ytimg\.com)$/i.test((() => {
    try { return new URL(String(args.url || '')).hostname; } catch (e) { return ''; }
  })());
  if (_ytHost && (/^youtube_/.test(strategy) || /^http_audio_video_one_source/.test(strategy))) {
    const r = await runOneSourceParallel(args, signal, ffArgs, out);
    if (r) return r;
    diag2('oneSourceFallback', strategy);
  }
  return await runFfmpeg(args, signal, out, null, ffArgs);
}

/* ═══════════════════════ 消息循环 ═══════════════════════ */
async function onMessage(name, data) {
  if (name === 'is_ready') { post('is_ready_success', null); return; }

  /* 调试开关：cf_skip_write=1 时预取只抓不写（对照实验用，不改变正常路径） */
  if (name === 'cf_set_flags') {
    try {
      globalThis.__cfSkipWrite = !!(data && data.skipWrite);
      globalThis.__cfFetchPar = Number(data && data.par) || 0;
      __rangePer = Number(data && data.rangePer) || 0;
      diag2('flags', 'skipWrite=' + globalThis.__cfSkipWrite + ' par=' + globalThis.__cfFetchPar);
    } catch (e) {}
    return;
  }

  if (name === 'revoke_blob_url') {
    try { URL.revokeObjectURL(data && data.blob_url); } catch (e) {}
    return;
  }

  /* PAUSED_SET_CLEAR：非暂停的中止要清掉标记，否则下次同 id 派发会误以为还在暂停态 */
  if (name === 'abort_download' && data && data.download_id) pausedSet.delete(data.download_id);
  if (name === 'abort_download' || name === 'pause_download') {
    const id = data && data.download_id;
    if (name === 'pause_download' && id) pausedSet.add(id);
    const c = controllers.get(id);
    if (c) c.abort();
    return;
  }

  if (name === 'download') {
    const args = unpackArgs(data && data.download_args);
    if (!args.download_id) { post('cf_worker_err', { kind: 'no_download_id' }); return; }
    /* 同 id 的快速重复派发不应并发打开同一个 OPFS 文件。暂停后的重派会等旧 run 完成清理。 */
    let previous;
    while ((previous = activeRuns.get(args.download_id))) {
      if (!previous.controller.signal.aborted) {
        diag2('duplicateDownloadIgnored', String(args.download_id).slice(0, 60));
        return;
      }
      diag2('resumeWaitForCleanup', String(args.download_id).slice(0, 60));
      try { await previous.promise; } catch (e) {}
      if (activeRuns.get(args.download_id) === previous) activeRuns.delete(args.download_id);
    }
    const ctrl = new AbortController();
    controllers.set(args.download_id, ctrl);
    const runPromise = Promise.resolve().then(() => runDownload(args, ctrl.signal));
    const activeRun = { controller: ctrl, promise: runPromise };
    activeRuns.set(args.download_id, activeRun);
    const cleanup = () => {
      if (activeRuns.get(args.download_id) === activeRun) activeRuns.delete(args.download_id);
      if (controllers.get(args.download_id) === ctrl) controllers.delete(args.download_id);
    };
    runPromise.then(cleanup, cleanup);
    let done = false, aborted = false;
    const race = new Promise((res) => {
      ctrl.signal.addEventListener('abort', () => { if (!done) aborted = true; res(1); });
    });
    let res = null;
    try {
      res = await Promise.race([
        runPromise.then((v) => { done = true; return v; }),
        race,
      ]);
    } catch (e) {
      post('download_error', { download_id: args.download_id, error: E_OTHER(String((e && e.message) || e)) });
      return;
    }
    ctrl.abort();
    if (aborted && !done) {
      post('download_result', {
        download_id: args.download_id, aborted_no_partial: true,
        ending_reason: E_USER_ABORT(), internal_filename: undefined, internal_bloburl: undefined,
      });
    } else if (res) {
      post('download_result', res);
    } else {
      // runDownload 内部已经发过 download_error
    }
    post('download_progress', { download_id: args.download_id, progress: { status: 'finalizing' } });
    return;
  }

  post('cf_worker_err', { kind: 'unknown_msg', msg: String(name) });
}

/* ───────────────────── 启动 ───────────────────── */
ensureBC();
post('is_ready_success', null);          // 主动报到一次（旧实现也这么做）

/* 全局异常自报：worker 里的 rejection 默认是静默的，必须报出来 */
try {
  globalThis.addEventListener('unhandledrejection', (e) => {
    try {
      const r = e && e.reason;
      post('cf_worker_err', {
        kind: 'unhandledrejection',
        msg: String((r && r.message) || r),
        stack: String((r && r.stack) || '').slice(0, 400),
      });
    } catch (_) {}
  });
} catch (e) {}
