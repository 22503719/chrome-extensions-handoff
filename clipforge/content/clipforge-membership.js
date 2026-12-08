/* Membership UI: English-only, accurate build/entitlement state, one checkout price source. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const PAY_URL = 'https://rules.facailo.xyz/pay.html';
  const BILLING_EMAIL = 'zhaoheng588@gmail.com';
  let current = { pro: false, plan: 'free' };
  const say = (text, kind = '') => { $('msg').textContent = text; $('msg').className = 'msg ' + kind; };
  async function paintStatus() {
    try { current = await CF_License.status(); } catch { current = { pro: false, plan: 'free' }; }
    const preview = current.source === 'local-pro';
    document.documentElement.lang = 'en';
    $('status').textContent = preview ? 'Preview access' : current.pro ? 'PRO · ' + ({ lifetime: 'Lifetime', yearly: 'Yearly', monthly: 'Monthly' }[current.plan] || 'Active') : 'Free plan';
    $('status').className = 'status' + (current.pro ? ' pro' : '');
    $('sub').textContent = preview ? 'All features included. No purchase or activation is required for this build.' : current.pro ? 'Your PRO access is active.' : 'Standard downloads and subtitles are included. PRO adds batch downloads.';
    $('accessNote').textContent = preview ? 'Preview access is included with this build. It is not a paid lifetime license.' : current.exp ? 'Access expires on ' + new Date(current.exp).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) + '.' : current.pro ? 'All PRO features are available in this browser.' : 'Your available download allowance is shown in the video panel.';
    $('plans').hidden = preview || !!current.pro;
    $('pricingNote').hidden = preview || !!current.pro;
    $('comparison').hidden = !!current.pro;
    $('included').hidden = !current.pro;
    $('activation').hidden = preview;
    $('restoreGo').hidden = preview;
    $('pricingGo').hidden = preview || !current.pro || current.plan === 'lifetime';
    $('restorePurchase').hidden = preview;
    $('billingSupport').hidden = preview;
    try { const stored = await chrome.storage.local.get(CF_License.STORE_KEY); $('clearGo').hidden = !stored[CF_License.STORE_KEY]; } catch { $('clearGo').hidden = true; }
  }
  async function activate() {
    const code = $('code').value.trim();
    if (!code) { say('Enter your activation code.', 'err'); $('code').focus(); return; }
    $('actGo').disabled = true;
    try {
      const r = await CF_License.activate(code);
      say(r.ok ? 'License activated.' : r.err === 'EXPIRED' ? 'This license has expired.' : r.err === 'NOT_YET' ? 'This license is not active yet.' : 'Code not recognized. Check it and try again.', r.ok ? 'ok' : 'err');
      if (r.ok) $('code').value = '';
      await paintStatus();
    } catch { say('Could not activate your license. Try again.', 'err'); }
    finally { $('actGo').disabled = false; }
  }
  async function restore() {
    $('restoreGo').disabled = true;
    try {
      const r = await CF_License.sync();
      say(r.ok && (r.updated || r.same) ? 'Access found for this installation.' : r.revoked ? 'This license is no longer active.' : r.ok ? 'No purchase was found for this installation. Use the email recovery form to request help on another device.' : 'Could not connect. Your existing access is unchanged.', r.ok ? '' : 'err');
      await paintStatus();
    } catch { say('Could not connect. Your existing access is unchanged.', 'err'); }
    finally { $('restoreGo').disabled = false; }
  }
  function prepareRestoreRequest(event) {
    event.preventDefault();
    const email = $('purchaseEmail').value.trim();
    if (!email || !$('purchaseEmail').checkValidity()) { $('purchaseEmail').reportValidity(); return; }
    const order = $('orderRef').value.trim();
    const body = [
      'I would like help restoring my ClipForge Studio purchase on another device.',
      '',
      'Purchase email: ' + email,
      'Order reference: ' + (order || 'Not available'),
      '',
      'Please help me recover access for this purchase.',
    ].join('\n');
    $('restoreRequestMail').href = 'mailto:' + BILLING_EMAIL + '?subject=' + encodeURIComponent('ClipForge Studio purchase recovery') + '&body=' + encodeURIComponent(body);
    $('restoreRequestMail').hidden = false;
    say('Recovery email prepared. Open it and send the request to support.', 'ok');
  }
  async function buy(plan) {
    if (!['monthly', 'yearly', 'lifetime'].includes(plan)) return;
    if (current.source === 'local-pro' || current.pro && current.plan === 'lifetime') { say('All features are already included. No purchase is needed.'); return; }
    const install = await CF_License.installId();
    if (!install) { say('Could not prepare checkout. Try again.', 'err'); return; }
    const url = new URL(PAY_URL); url.searchParams.set('plan', plan); url.searchParams.set('src', 'clipforge'); url.searchParams.set('install', install);
    await chrome.tabs.create({ url: url.href });
    say('Checkout opened. Current prices and billing terms are shown there.');
  }
  document.addEventListener('DOMContentLoaded', () => {
    paintStatus();
    $('actGo').onclick = activate;
    $('code').onkeydown = e => { if (e.key === 'Enter') activate(); };
    $('restoreGo').onclick = restore;
    $('restoreRequestForm').addEventListener('submit', prepareRestoreRequest);
    $('clearGo').onclick = async () => { await CF_License.clear(); say('License removed from this browser.'); paintStatus(); };
    $('pricingGo').onclick = () => { $('plans').hidden = false; $('pricingNote').hidden = false; $('plans').scrollIntoView({ behavior: 'smooth' }); };
    document.querySelectorAll('[data-plan]').forEach(b => { b.onclick = () => buy(b.dataset.plan).catch(() => say('Could not open checkout. Try again.', 'err')); });
  });
})();
