/**
 * @file e2e/launch.spec.js
 * @description Unit tests for the Browser Run launch policy (src/launch.ts):
 * when the Worker waits for a launch slot, when it reports "busy" and when it
 * gives up. No server or browser involved — limits, launch and the clock are
 * fakes.
 */
import { test, expect } from '@playwright/test';
import { acquireBrowser, BrowserUnavailable, isRateLimited, LAUNCH_WAIT_MAX_MS } from '../src/launch.ts';

const QUOTA = new Error('Unable to create new browser: code: 429: message: Rate limit exceeded');
const BROKEN = new Error('Unable to create new browser: code: 500: message: pid 4290 crashed');

// `limits` and `launch` are scripts: one entry per call, the last one repeats.
// A launch entry that is an Error is thrown, anything else is the browser.
function harness({ limits, launch }) {
  const h = { time: 0, launches: 0, slept: [] };
  const step = (script, i) => script[Math.min(i, script.length - 1)];
  let limitCalls = 0;
  h.deps = {
    limits: async () => step(limits, limitCalls++),
    launch: async () => {
      const outcome = step(launch, h.launches++);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    sleep: async (ms) => { h.slept.push(ms); h.time += ms; },
    now: () => h.time,
  };
  return h;
}
const allowed = { allowedBrowserAcquisitions: 1, timeUntilNextAllowedBrowserAcquisition: 0 };
const wait = (s) => ({ allowedBrowserAcquisitions: 0, timeUntilNextAllowedBrowserAcquisition: s });

test('launches straight away when a slot is free', async () => {
  const h = harness({ limits: [allowed], launch: ['browser'] });
  expect(await acquireBrowser(h.deps)).toBe('browser');
  expect(h.slept).toEqual([]);
});

test('waits for the next launch slot instead of failing', async () => {
  const h = harness({ limits: [wait(18), allowed], launch: ['browser'] });
  expect(await acquireBrowser(h.deps)).toBe('browser');
  expect(h.slept).toEqual([18_000]);
  expect(h.launches).toBe(1);
});

test('reports busy, with the wait as Retry-After, when the slot is too far off', async () => {
  const h = harness({ limits: [wait(40)], launch: ['browser'] });
  const err = await acquireBrowser(h.deps).catch((e) => e);
  expect(err).toBeInstanceOf(BrowserUnavailable);
  expect(err.retryAfter).toBe(40);
  expect(h.launches).toBe(0);
  expect(h.slept).toEqual([]);
});

test('a quota refusal despite a free slot is the daily cap: busy for an hour, no retries', async () => {
  const h = harness({ limits: [{ ...allowed, usedBrowserTimeSeconds: 600 }], launch: [QUOTA] });
  const err = await acquireBrowser(h.deps).catch((e) => e);
  expect(err).toBeInstanceOf(BrowserUnavailable);
  expect(err.retryAfter).toBe(3600);
  expect(err.message).toContain('600s');
  expect(h.launches).toBe(1);
});

test('a launch that fails for another reason is retried once, then surfaces as itself', async () => {
  const h = harness({ limits: [allowed], launch: [BROKEN] });
  const err = await acquireBrowser(h.deps).catch((e) => e);
  // Not "busy": the caller turns this into a 502, not a 503 with Retry-After.
  expect(err).toBe(BROKEN);
  expect(h.launches).toBe(2);
  // …and it took about a second, not the whole launch-wait window.
  expect(h.time).toBeLessThan(LAUNCH_WAIT_MAX_MS / 5);
});

test('a launch that fails slowly, using up the wait window, still surfaces as itself', async () => {
  const h = harness({ limits: [allowed], launch: [BROKEN] });
  const launch = h.deps.launch;
  // e.g. the browser process timing out on startup rather than failing fast.
  h.deps.launch = async () => { h.time += LAUNCH_WAIT_MAX_MS; return launch(); };
  const err = await acquireBrowser(h.deps).catch((e) => e);
  // Not BrowserUnavailable: that would tell the visitor the rendering budget
  // is in use and to retry in a second.
  expect(err).toBe(BROKEN);
  expect(h.launches).toBe(1);
});

test('a single failed launch is ridden out', async () => {
  const h = harness({ limits: [allowed], launch: [BROKEN, 'browser'] });
  expect(await acquireBrowser(h.deps)).toBe('browser');
  expect(h.launches).toBe(2);
});

test('without limits, quota refusals are retried until the wait window closes', async () => {
  const h = harness({ limits: [undefined], launch: [QUOTA] });
  const err = await acquireBrowser(h.deps).catch((e) => e);
  expect(err).toBeInstanceOf(BrowserUnavailable);
  expect(h.time).toBeLessThanOrEqual(LAUNCH_WAIT_MAX_MS);
  expect(h.launches).toBeGreaterThan(1);
});

test('isRateLimited needs the status marker, not just the digits', () => {
  expect(isRateLimited(QUOTA)).toBe(true);
  expect(isRateLimited(new Error('Browser time limit exceeded for today'))).toBe(true);
  expect(isRateLimited(BROKEN)).toBe(false);
});
