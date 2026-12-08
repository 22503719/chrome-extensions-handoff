/* Optional desktop downloads. No job is submitted before explicit activation. */
(() => {
  'use strict';
  const BASE = 'http://127.0.0.1:19837';
  const PREF = 'cf_desktop_preferences', JOBS = 'cf_desktop_jobs';
  const terminal = new Set(['done', 'error', 'cancelled']);
  let preferences = { enabled: false }, jobs = [], online = false, info = null;
  let revision = 0, wakePromise = null, timer = 0, polling = false, message = '';
  const listeners = new Set();
  const emit = structural => {
    if (structural) revision++;
    for (const listener of listeners) { try { listener(); } catch (_) {} }
    updateDom();
  };
  const saveJobs = () => chrome.storage.local.set({ [JOBS]: jobs.slice(-100) });
  async function releaseTicket(job) {
    if (!job?.ticket || job.ticketReleased) return;
    try {
      const result = await window.CF_License?.quotaRelease(job.ticket);
      if (result?.ok === true) { job.ticketReleased = true; return true; }
    } catch (_) {}
    return false;
  }
  async function attachTicket(id, ticket) {
    const job = jobs.find(item => item.id === id); if (!job || !ticket) return;
    if (job.ticket && job.ticket !== ticket) { await releaseTicket({ ticket }); return; }
    job.ticket = ticket;
    if (['error', 'cancelled'].includes(job.state)) await releaseTicket(job);
    await saveJobs();
  }
  async function request(path, body, timeout = 6000) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeout);
    try {
      const response = await fetch(BASE + path, { method: body ? 'POST' : 'GET', cache: 'no-store',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || 'Desktop request failed');
      return data;
    } finally { clearTimeout(t); }
  }
  async function ping() {
    const before = online;
    try {
      info = await request('/ping', null, 2500);
      online = info.name === 'clipforge-companion' && Number(info.apiVersion) >= 2;
    } catch (_) { online = false; info = null; }
    if (before !== online) emit(true);
    return online;
  }
  async function ensure() {
    if (await ping()) return true;
    if (!wakePromise) wakePromise = (async () => {
      try {
        const response = await chrome.runtime.sendNativeMessage('com.clipforge.desktop', { action: 'ensure_running' });
        if (!response || !response.ok) throw new Error(response?.error || 'Desktop app could not start');
        return await ping();
      } catch (_) { return false; }
      finally { wakePromise = null; }
    })();
    return wakePromise;
  }
  function address(media, caps) {
    const cfg = caps && caps.desktop;
    if (!cfg || cfg.enabled !== true || !media || media.hasDrm) return '';
    let candidate = '';
    if (cfg.idFromThumb && cfg.pageTemplate) {
      try {
        const id = new RegExp(cfg.idFromThumb).exec(String(media.thumbnail || ''))?.[1];
        if (id) candidate = String(cfg.pageTemplate).split('{id}').join(encodeURIComponent(id));
      } catch (_) {}
    }
    if (!candidate) candidate = String(media._site?.pageUrl || media.initiator || '');
    try {
      const url = new URL(candidate);
      if (!/^https?:$/.test(url.protocol) || (cfg.pageMatch && !new RegExp(cfg.pageMatch).test(url.href))) return '';
      return url.href;
    } catch (_) { return ''; }
  }
  const eligible = (media, entry, caps) => !!address(media, caps) && !!entry && !entry.audioOnly;
  function format(entry) {
    const height = Math.floor(Number(entry.h) || 0), limit = height > 0 ? '[height=' + height + ']' : '';
    const container = String(entry.demuxer || '').toLowerCase();
    if (container === 'mp4') return 'bv*' + limit + '[ext=mp4]+ba[ext=m4a]/b' + limit + '[ext=mp4]';
    if (container === 'webm') return 'bv*' + limit + '[ext=webm]+ba[ext=webm]/b' + limit + '[ext=webm]';
    return 'bv*' + limit + '+ba/b' + limit;
  }
  async function enable() {
    await ready;
    if (!await ensure()) { message = 'Install or update Desktop Downloader to enable automatic downloads.'; emit(true); throw new Error(message); }
    preferences = { enabled: true };
    await chrome.storage.local.set({ [PREF]: preferences });
    message = 'Desktop Downloader enabled. Use the Download buttons on your videos.'; emit(true);
    return true;
  }
  async function disable() {
    preferences = { enabled: false };
    await chrome.storage.local.set({ [PREF]: preferences });
    message = 'Desktop Downloader disabled. New downloads use the browser.'; emit(true);
  }
  function jobFor(media, caps) {
    const url = address(media, caps);
    return url ? [...jobs].reverse().find(job => job.url === url && job.state !== 'cancelled') || null : null;
  }
  async function tryStart(media, entry, caps) {
    await ready;
    if (!preferences.enabled || !eligible(media, entry, caps)) return null;
    const previous = jobFor(media, caps);
    if (previous && !terminal.has(previous.state)) return { ok: true, desktop: true, download_id: previous.id };
    if (!await ensure()) { message = 'Desktop app unavailable. This download uses the browser instead.'; emit(true); return null; }
    const url = address(media, caps);
    let response;
    try { response = await request('/download', { url, format: format(entry) }, 12000); }
    catch (_) {
      message = 'Could not confirm the desktop job. Check Desktop Downloader before retrying.'; emit(true);
      throw new Error(message);
    }
    const job = { id: response.jobId, hash: media.hash, url, title: media.title || 'Video', thumbnail: media.thumbnail || '',
      quality: Number(entry.h) || 0, container: String(entry.demuxer || 'mp4'), state: 'starting', pct: 0, createdAt: Date.now(), file: '', speed: '', eta: '' };
    jobs.push(job); await saveJobs(); schedule(); message = ''; emit(true);
    return { ok: true, desktop: true, download_id: job.id };
  }
  async function action(id, name) {
    if (!['pause', 'resume', 'cancel', 'reveal'].includes(name)) return;
    const response = await request('/' + name, { id });
    const job = jobs.find(item => item.id === id);
    if (job && response.state) job.state = response.state;
    else if (job && name === 'cancel') job.state = 'cancelled';
    if (job?.state === 'cancelled') await releaseTicket(job);
    if (name !== 'reveal') { await saveJobs(); emit(true); schedule(); }
  }
  async function poll() {
    if (polling) return; polling = true;
    try {
      let changed = false;
      for (const job of jobs.filter(item => !terminal.has(item.state))) {
        try {
          const data = await request('/status?id=' + encodeURIComponent(job.id));
          const before = job.state;
          Object.assign(job, { state: data.state, pct: Number(data.pct) || 0, speed: data.speed || '', eta: data.eta || '', file: data.file || '', error: data.error || '', total: data.total || '' });
          if (before !== job.state) changed = true;
        } catch (error) {
          if (/NO_SUCH_JOB/.test(error.message)) { job.state = 'error'; job.error = 'Desktop app restarted. Start this download again.'; changed = true; }
        }
      }
      for (const job of jobs.filter(item => ['error', 'cancelled'].includes(item.state))) {
        if (await releaseTicket(job)) changed = true;
      }
      if (changed) await saveJobs();
      emit(changed);
      if (!jobs.some(needsPolling) && timer) { clearInterval(timer); timer = 0; }
    } finally { polling = false; }
  }
  function needsPolling(job) { return !terminal.has(job.state) || (['error', 'cancelled'].includes(job.state) && job.ticket && !job.ticketReleased); }
  function schedule() { if (!timer && jobs.some(needsPolling)) timer = setInterval(poll, 1500); }
  function node(tag, className, text) {
    const element = document.createElement(tag); if (className) element.className = className;
    if (text != null) element.textContent = text; return element;
  }
  function button(text, handler, className = 'mini') {
    const element = node('button', className, text); element.type = 'button';
    element.onclick = async () => { element.disabled = true; try { await handler(); } catch (error) { message = error.message; emit(true); } finally { element.disabled = false; } };
    return element;
  }
  function renderJob(job) {
    const wrap = node('div', 'cf-desktop-job'); wrap.dataset.jobId = job.id;
    const header = node('div', 'cf-desktop-job-head'); header.append(node('span', 'cf-desktop-tag', 'Desktop Downloader'), node('span', 'cf-desktop-status'));
    const progress = node('div', 'cf-desktop-track'); progress.append(node('span', 'cf-desktop-bar')); progress.setAttribute('role', 'progressbar');
    const controls = node('div', 'cf-desktop-controls');
    if (['starting', 'downloading'].includes(job.state)) controls.append(button('Pause', () => action(job.id, 'pause')));
    if (job.state === 'paused') controls.append(button('Resume', () => action(job.id, 'resume')));
    if (!terminal.has(job.state)) controls.append(button('Cancel', () => action(job.id, 'cancel')));
    if (job.state === 'done') controls.append(button('Show file', () => action(job.id, 'reveal')));
    if (job.state === 'error') controls.append(node('span', 'cf-desktop-error', job.error || 'Download failed. Try again.'));
    wrap.append(header, progress, controls); return wrap;
  }
  function renderTask(media, caps) {
    const job = jobFor(media, caps);
    if (!job || job.state === 'error') return null;
    return renderJob(job);
  }
  function updateDom() {
    if (!document.querySelectorAll) return;
    for (const element of document.querySelectorAll('.cf-desktop-job')) {
      const job = jobs.find(item => item.id === element.dataset.jobId); if (!job) continue;
      const status = element.querySelector('.cf-desktop-status');
      if (status) status.textContent = job.state === 'done' ? 'Saved' : job.state === 'paused' ? 'Paused' : job.state === 'merging' ? 'Merging…' : job.state === 'error' ? 'Failed' : [Math.round(job.pct || 0) + '%', job.speed, job.eta && 'ETA ' + job.eta].filter(Boolean).join(' · ');
      const bar = element.querySelector('.cf-desktop-bar'); if (bar) bar.style.width = Math.min(100, Math.max(0, Number(job.pct) || 0)) + '%';
      element.querySelector('.cf-desktop-track')?.setAttribute('aria-valuenow', String(Number(job.pct) || 0));
    }
  }
  function openSettings() {
    document.querySelector('.cf-desktop-overlay')?.remove();
    const overlay = node('div', 'cf-desktop-overlay'), dialog = node('section', 'cf-desktop-dialog');
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-label', 'Desktop Downloader settings');
    const title = node('div', 'cf-desktop-dialog-title'); title.append(node('strong', '', 'Desktop Downloader'), button('×', () => overlay.remove()));
    dialog.append(title, node('p', '', 'Enable once. Supported video cards then use the desktop app automatically, with your selected quality. It starts in the background when needed.'));
    dialog.append(node('p', 'cf-desktop-connection', online ? '● Desktop app ready' : 'Desktop app not installed, not running, or needs an update.'));
    if (info?.outdir) dialog.append(node('p', 'cf-desktop-location', 'Save to: ' + info.outdir));
    if (message) dialog.append(node('p', 'cf-desktop-error', message));
    const controls = node('div', 'cf-desktop-dialog-actions');
    controls.append(button(preferences.enabled ? 'Turn off automatic downloads' : 'Enable automatic downloads', async () => { try { if (preferences.enabled) await disable(); else await enable(); } finally { openSettings(); } }, 'primary'));
    controls.append(button('Install / repair desktop app', () => chrome.tabs.create({ url: chrome.runtime.getURL('content/desktop-setup.html') })));
    dialog.append(controls);
    const recent = jobs.filter(job => job.state !== 'cancelled').slice(-5).reverse();
    if (recent.length) {
      dialog.append(node('strong', 'cf-desktop-recent-title', 'Recent desktop downloads'));
      for (const job of recent) { const item = node('div', 'cf-desktop-recent'); item.append(node('div', 'cf-desktop-recent-name', job.title), renderJob(job)); dialog.append(item); }
    }
    overlay.append(dialog); overlay.onclick = event => { if (event.target === overlay) overlay.remove(); };
    overlay.addEventListener('keydown', event => { if (event.key === 'Escape') overlay.remove(); });
    document.body.append(overlay); title.querySelector('button').setAttribute('aria-label', 'Close Desktop Downloader settings'); title.querySelector('button').focus(); updateDom();
  }
  function mount(container, caps) {
    if (caps?.desktop?.enabled !== true) return;
    const strip = button('', openSettings, 'cf-desktop-entry');
    strip.append(node('span', 'cf-desktop-entry-name', 'Desktop Downloader'), node('span', 'cf-desktop-entry-state', !preferences.enabled ? 'Optional · Set up for YouTube' : online ? 'Ready · Automatic' : 'Offline · Browser fallback'));
    strip.setAttribute('aria-label', 'Manage Desktop Downloader'); container.append(strip);
    if (message) container.append(node('div', 'cf-desktop-notice', message));
  }
  const ready = (async () => {
    try { const saved = await chrome.storage.local.get([PREF, JOBS]); preferences = { enabled: saved[PREF]?.enabled === true }; jobs = Array.isArray(saved[JOBS]) ? saved[JOBS] : []; } catch (_) {}
    await ping(); schedule(); emit(true);
  })();
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[PREF]) { preferences = { enabled: changes[PREF].newValue?.enabled === true }; emit(true); }
    if (changes[JOBS] && Array.isArray(changes[JOBS].newValue)) { jobs = changes[JOBS].newValue; schedule(); emit(true); }
  });
  window.CFDesktop = { ready, enable, disable, tryStart, address, jobFor, action, poll, attachTicket, openSettings, mount, renderTask, updateDom,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    label(media, entry, caps) { return preferences.enabled && online && eligible(media, entry, caps) ? '⚡ Desktop Download' : '↓ Download'; },
    get enabled() { return preferences.enabled; }, get online() { return online; }, get revision() { return revision; } };
})();
