/**
 * @file e2e/fixtures.js
 * @description Hermetic `page` fixture: only requests to the local server go
 * through; everything else (the Chatwoot widget SDK, Google Fonts imported by
 * some themes) is answered with a local stub. Every test fails on console
 * errors, uncaught exceptions and failed or 4xx/5xx same-origin requests.
 */
import { test as base, expect } from '@playwright/test';

// The Worker loads the Chatwoot SDK and calls window.chatwootSDK.run() from
// the script's onload. Stub it so that call succeeds and is observable.
const CHATWOOT_SDK_STUB = 'window.chatwootSDK={run:function(o){window.__chatwootRun=o;}};';

export const test = base.extend({
  external: async ({}, use) => { await use([]); },
  page: async ({ page, baseURL, external }, use) => {
    const origin = new URL(baseURL).origin;
    const isLocal = (url) => url.startsWith(`${origin}/`);
    const problems = [];

    await page.route('**/*', (route) => {
      const req = route.request();
      const url = req.url();
      if (isLocal(url)) return route.continue();
      external.push(url);
      if (url.startsWith('https://support.aswincloud.com/packs/js/sdk.js')) {
        return route.fulfill({ status: 200, contentType: 'text/javascript', body: CHATWOOT_SDK_STUB });
      }
      if (req.resourceType() === 'stylesheet') {
        return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
      }
      return route.fulfill({ status: 204, body: '' });
    });
    page.on('console', (m) => { if (m.type() === 'error') problems.push(`console.error: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('requestfailed', (r) => {
      if (isLocal(r.url())) problems.push(`request failed: ${r.url()} (${r.failure()?.errorText})`);
    });
    page.on('response', (r) => {
      if (isLocal(r.url()) && r.status() >= 400) problems.push(`HTTP ${r.status()}: ${r.url()}`);
    });

    await use(page);
    expect(problems, 'console errors / failed same-origin requests').toEqual([]);
  },
});

export { expect };
