/**
 * @file e2e/http.spec.js
 * @description HTTP-level behaviour of the Worker (headers, caching, error
 * responses), checked with plain requests against `wrangler dev`.
 */
import { test, expect } from '@playwright/test';

const PAGES = ['/', '/themes', '/themes/bauhaus', '/favicon.ico', '/no-such-page'];

test('every response carries the baseline security headers', async ({ request }) => {
  for (const path of PAGES) {
    const h = (await request.get(path)).headers();
    expect(h['x-content-type-options'], path).toBe('nosniff');
    expect(h['referrer-policy'], path).toBe('strict-origin-when-cross-origin');
    expect(h['permissions-policy'], path).toContain('camera=()');
    expect(h['content-security-policy'], path).toContain("frame-ancestors 'self'");
  }
});

test('HTML responses also restrict base-uri, forms and plugins', async ({ request }) => {
  for (const path of ['/', '/themes', '/themes/bauhaus', '/no-such-page']) {
    const csp = (await request.get(path)).headers()['content-security-policy'];
    for (const directive of ["base-uri 'self'", "form-action 'self'", "object-src 'none'"]) {
      expect(csp, path).toContain(directive);
    }
  }
});

test('pages are small: the photo is a separate, immutable asset', async ({ request }) => {
  const page = await request.get('/');
  const html = await page.text();
  expect(html).not.toMatch(/data:image\/(png|jpeg)/);
  expect(html.length).toBeLessThan(150_000);

  const src = html.match(/src="(\/assets\/photo-[0-9a-f]{16}\.[a-z]+)"/)?.[1];
  expect(src).toBeTruthy();
  const photo = await request.get(src);
  expect(photo.status()).toBe(200);
  expect(photo.headers()['content-type']).toMatch(/^image\/(png|jpeg)$/);
  expect(photo.headers()['cache-control']).toContain('immutable');
  // …and web-sized: the pages get the small JPEG copy (photo.web.<hash>.jpg),
  // not the ~1.2 MB original the PDFs are rendered with. This fails when
  // photo.jpg is replaced without running `npm run photo`.
  const size = (await photo.body()).length;
  expect(size).toBeGreaterThan(10_000);
  expect(size).toBeLessThan(150_000);

  // Only the current hash exists; anything else under /assets/ is a 404.
  expect((await request.get('/assets/photo-0000000000000000.png')).status()).toBe(404);
});

test('conditional requests revalidate with 304', async ({ request }) => {
  const first = await request.get('/themes/bauhaus');
  const etag = first.headers().etag;
  expect(etag).toMatch(/^"web-[0-9a-f]{16}"$/);

  // Exact, weak (as rewritten by a compressing proxy), in a list, and "*".
  for (const value of [etag, `W/${etag}`, `"something-else", W/${etag}`, '*']) {
    const again = await request.get('/themes/bauhaus', { headers: { 'if-none-match': value } });
    expect(again.status(), value).toBe(304);
    expect(again.headers().etag).toBe(etag);
  }
  const stale = await request.get('/themes/bauhaus', { headers: { 'if-none-match': '"web-0000000000000000"' } });
  expect(stale.status()).toBe(200);

  // Each theme page has its own tag.
  expect((await request.get('/')).headers().etag).not.toBe(etag);
});

test('?preview serves the bare theme for gallery thumbnails', async ({ request, baseURL }) => {
  const origin = new URL(baseURL).origin;
  const full = await request.get('/themes/bauhaus');
  const preview = await request.get('/themes/bauhaus?preview');
  expect(preview.status()).toBe(200);
  const html = await preview.text();
  // The theme and its photo, but no top bar, chat widget or scripts…
  expect(html).toMatch(/src="\/assets\/photo-[0-9a-f]{16}\.[a-z]+"/);
  expect(html).not.toContain('id="topbar"');
  expect(html).not.toContain('<script');
  // …kept out of search results and pointed at the real page.
  expect(html).toContain('<meta name="robots" content="noindex">');
  expect(html).toContain(`<link rel="canonical" href="${origin}/themes/bauhaus">`);
  // Same framing policy as every page: only this site may embed it.
  expect(preview.headers()['content-security-policy']).toContain("frame-ancestors 'self'");

  // A different document from the full page, so a different validator.
  const etag = preview.headers().etag;
  expect(etag).toMatch(/^"web-[0-9a-f]{16}"$/);
  expect(etag).not.toBe(full.headers().etag);
  const again = await request.get('/themes/bauhaus?preview', { headers: { 'if-none-match': etag } });
  expect(again.status()).toBe(304);
});

test('unknown paths get a helpful 404 page', async ({ request }) => {
  for (const path of ['/no-such-page', '/themes/no-such-theme', '/themes/bauhaus/extra/bits']) {
    const resp = await request.get(path);
    expect(resp.status(), path).toBe(404);
    expect(resp.headers()['content-type']).toContain('text/html');
    const html = await resp.text();
    expect(html).toContain('Page not found');
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/themes"');
    // The requested path is never echoed back into the page.
    expect(html).not.toContain('no-such');
  }
});

test('non-GET methods are rejected with 405 and an Allow header', async ({ request }) => {
  const resp = await request.post('/', { data: 'x' });
  expect(resp.status()).toBe(405);
  expect(resp.headers().allow).toBe('GET, HEAD');
});

test('link-preview and structured metadata point at real resources', async ({ request, baseURL }) => {
  const origin = new URL(baseURL).origin;
  const html = await (await request.get('/themes/bauhaus')).text();

  const image = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
  expect(image).toMatch(new RegExp(`^${origin}/assets/photo-[0-9a-f]{16}\\.(png|jpg)$`));
  expect((await request.get(image)).status()).toBe(200);

  const json = html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)?.[1];
  const person = JSON.parse(json);
  expect(person['@type']).toBe('Person');
  expect(person.url).toBe(`${origin}/`);
  expect(person.image).toBe(image);
  // Profile links are taken from the theme's own contact block.
  expect(person.sameAs).toEqual(['https://github.com/Aswincloud', 'https://linkedin.com/in/aswin4122001']);
});
