/* Shared user-facing actions. Never modify downloads owned by other sources. */
(() => {
  'use strict';
  async function clearCompleted() {
    const own = (await chrome.downloads.search({ state: 'complete' }))
      .filter(item => item.byExtensionId === chrome.runtime.id && item.state === 'complete');
    const results = await Promise.allSettled(own.map(item => chrome.downloads.erase({ id: item.id })));
    return results.filter(result => result.status === 'fulfilled').length;
  }
  async function rulesStatus() {
    const R = globalThis.CF_RULES;
    if (!R) throw new Error('Site updates are not ready');
    const current = await R.siteRuleFor('');
    const stored = (await chrome.storage.local.get(R.CACHE_KEY))[R.CACHE_KEY];
    const verified = stored ? await R.verifyRulesFile(stored) : null;
    const rules = current.rules || R.DEFAULT_RULES;
    const cached = !!(verified && verified.version === rules.version);
    return { version: rules.version, sites: rules.sites.length, source: cached ? 'cached' : 'built-in', checkedAt: cached ? Number(stored.fetchedAt) || 0 : 0 };
  }
  globalThis.CF_UX = { clearCompleted, rulesStatus };
})();
