// When to launch a Browser Run browser, when to wait, and when to give up.
// Kept free of Workers and puppeteer imports — the caller passes in `limits`,
// `launch` and the clock — so the policy can be unit-tested (e2e/launch.spec.js).

// Upper bound on how long a request waits for Browser Run to allow a launch.
// Workers Free permits one new browser every 20 seconds, so this covers one
// full cycle: a visitor who opens a second PDF right after the first waits
// for the next slot instead of getting an error.
export const LAUNCH_WAIT_MAX_MS = 25_000;
const LAUNCH_POLL_MS = 1_000;
// How many times a launch may fail for a reason that is NOT a quota refusal
// before the request gives up. One retry rides out a blip; beyond that the
// service is broken and every further attempt only spends launch budget while
// the visitor stares at a spinner.
const MAX_LAUNCH_FAILURES = 2;
const DAILY_CAP_RETRY_AFTER_S = 60 * 60;

// The part of puppeteer.limits() the policy reads.
export interface LaunchLimits {
  allowedBrowserAcquisitions: number;
  timeUntilNextAllowedBrowserAcquisition: number;
  usedBrowserTimeSeconds?: number;
}

export interface LaunchDeps<B> {
  // Current account limits, or undefined when they could not be fetched.
  limits(): Promise<LaunchLimits | undefined>;
  launch(): Promise<B>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

// Thrown when Browser Run will not give us a browser right now because of a
// quota. `retryAfter` is a hint in seconds for the client.
export class BrowserUnavailable extends Error {
  constructor(message: string, public readonly retryAfter: number) {
    super(message);
    this.name = "BrowserUnavailable";
  }
}

// Did Browser Run turn a launch down for quota reasons? @cloudflare/puppeteer
// reports the HTTP status as "… code: 429: message: …". Look for that exact
// marker, not a bare "429": other launch failures carry arbitrary text (process
// ids, timestamps) that contains those digits by chance, and were then reported
// as the daily cap with a one-hour Retry-After.
export function isRateLimited(err: unknown): boolean {
  const text = String(err).toLowerCase();
  return text.includes("code: 429") || text.includes("rate limit") || text.includes("time limit");
}

// Browser Run meters two things on Workers Free: new browsers (1 every 20 s,
// 3 concurrent) and total browser time (10 min per UTC day). Every render
// therefore launches a fresh browser and closes it the moment the PDF is out —
// an idle browser kept alive for reuse burns the daily budget just as fast as
// a working one (a 10-minute keep_alive costs the whole day's allowance). The
// 20-second launch cadence is what a visitor clicking through /themes hits
// first, so wait for the next slot rather than fail: `limits()` reports how
// many launches remain and how long until the next is allowed.
//
// Outcomes:
//  - a browser;
//  - BrowserUnavailable — a quota says no (launch cadence or daily time cap);
//  - the launch error itself — Browser Run is failing for some other reason.
//    Those are not worth waiting out: retried once, then rethrown.
export async function acquireBrowser<B>(deps: LaunchDeps<B>, maxWaitMs = LAUNCH_WAIT_MAX_MS): Promise<B> {
  const deadline = deps.now() + maxWaitMs;
  let lastErr: unknown;
  let failures = 0;
  for (;;) {
    const limits = await deps.limits();
    if (!limits || limits.allowedBrowserAcquisitions > 0) {
      try {
        return await deps.launch();
      } catch (err) {
        lastErr = err;
        if (!isRateLimited(err)) {
          if (++failures >= MAX_LAUNCH_FAILURES) throw err;
        } else if (limits) {
          // Launch budget said yes but Browser Run still refused: that is the
          // daily time cap, which no amount of waiting inside this request fixes.
          throw new BrowserUnavailable(
            `Browser Run refused a launch with budget available (${String(err)}); daily browser time used: ${limits.usedBrowserTimeSeconds ?? "?"}s`,
            DAILY_CAP_RETRY_AFTER_S,
          );
        }
      }
    }
    const waitMs = Math.max(LAUNCH_POLL_MS, (limits?.timeUntilNextAllowedBrowserAcquisition ?? 1) * 1000);
    if (deps.now() + waitMs > deadline) {
      // Out of time. Only a quota is "busy, come back later": when the last
      // thing that happened was a launch failing for another reason (slowly
      // enough to use up the window by itself), say so instead of blaming the
      // rendering budget and inviting a retry a second later.
      if (lastErr !== undefined && !isRateLimited(lastErr)) throw lastErr;
      throw new BrowserUnavailable(
        lastErr ? String(lastErr) : `Browser Run launch budget exhausted; next launch in ${limits?.timeUntilNextAllowedBrowserAcquisition ?? "?"}s`,
        Math.ceil(waitMs / 1000),
      );
    }
    await deps.sleep(waitMs);
  }
}
