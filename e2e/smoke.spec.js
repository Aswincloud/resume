/**
 * @file e2e/smoke.spec.js
 * @description Smoke tests for the resume Worker, served by `wrangler dev`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures.js';

// resume.html (default) + every themes/*.html, the same set embed.mjs bundles.
const THEME_COUNT = 1 + readdirSync(fileURLToPath(new URL('../themes', import.meta.url)))
  .filter((f) => f.endsWith('.html')).length;
const DEFAULT_TITLE = 'Aswin — Senior Software Engineer · Resume';

test('resume page loads with 200 and the right title', async ({ page }) => {
  const resp = await page.goto('/');
  expect(resp?.status()).toBe(200);
  expect(resp?.headers()['content-type']).toContain('text/html');
  await expect(page).toHaveTitle(DEFAULT_TITLE);
});

test('key resume content is present', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.name')).toHaveText('ASWIN');
  await expect(page.locator('.role')).toHaveText('Senior Software Engineer');
  for (const h of ['Contact', 'Skills', 'Education', 'Certifications']) {
    await expect(page.getByRole('heading', { name: h, exact: true })).toBeVisible();
  }
  for (const s of ['Profile', 'Experience', 'Projects']) {
    await expect(page.locator('.sec-title', { hasText: s })).toBeVisible();
  }
  // The photo is served once from a content-hashed URL (not inlined into
  // every page) and must decode.
  const photo = page.locator('img.photo');
  await expect(photo).toHaveAttribute('src', /^\/assets\/photo-[0-9a-f]{16}\.(png|jpg)$/);
  await expect.poll(() => photo.evaluate((img) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
  // Top bar: download link points at the default theme's PDF route.
  await expect(page.locator('#dl')).toHaveAttribute('href', '/Aswin_Resume.pdf?download');
});

test('theme picker switches to another theme', async ({ page }) => {
  await page.goto('/');
  const picker = page.locator('#theme');
  await expect(picker.locator('option')).toHaveCount(THEME_COUNT);
  await Promise.all([
    page.waitForURL('**/themes/bauhaus'),
    picker.selectOption('/themes/bauhaus'),
  ]);
  await expect(page).toHaveTitle(`${DEFAULT_TITLE} (Bauhaus / Bold Blocks)`);
  await expect(page.locator('#theme')).toHaveValue('/themes/bauhaus');
  await expect(page.locator('#dl')).toHaveAttribute('href', '/themes/bauhaus/Aswin_Resume.pdf?download');
});

test('theme picker can be browsed with the keyboard and switches on Enter', async ({ page }) => {
  await page.goto('/');
  const picker = page.locator('#theme');
  await picker.focus();
  // Arrowing through a closed <select> changes its value each time; that must
  // not navigate (it used to, one page load and one lost focus per key press).
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(300);
  expect(new URL(page.url()).pathname).toBe('/');
  await expect(picker).toBeFocused();
  await expect(picker).toHaveValue('/themes/dark-tech');
  // Leaving without confirming puts the picker back on the theme on screen.
  await picker.blur();
  await expect(picker).toHaveValue('/');

  await picker.focus();
  await page.keyboard.press('ArrowDown');
  await Promise.all([page.waitForURL('**/themes/swiss-minimal'), page.keyboard.press('Enter')]);
  // The instruction is exposed to assistive tech.
  await expect(page.locator('#theme')).toHaveAccessibleDescription(/press Enter/);
});

test('arrow keys step through themes, but not with a modifier held', async ({ page }) => {
  await page.goto('/');
  // Alt+Left is the browser's Back shortcut; it must not be hijacked.
  for (const combo of ['Alt+ArrowRight', 'Shift+ArrowRight', 'Control+ArrowLeft']) {
    await page.keyboard.press(combo);
  }
  await page.waitForTimeout(300);
  expect(new URL(page.url()).pathname).toBe('/');
  await Promise.all([page.waitForURL('**/themes/swiss-minimal'), page.keyboard.press('ArrowRight')]);
  await Promise.all([page.waitForURL((u) => u.pathname === '/'), page.keyboard.press('ArrowLeft')]);
});

test('picker shows the current theme after navigating Back', async ({ page }) => {
  await page.goto('/');
  await Promise.all([
    page.waitForURL('**/themes/bauhaus'),
    page.locator('#theme').selectOption('/themes/bauhaus'),
  ]);
  await page.goBack();
  await expect(page).toHaveTitle(DEFAULT_TITLE);
  await expect(page.locator('#theme')).toHaveValue('/');
});

test('theme pages point search engines at the canonical resume', async ({ page, baseURL }) => {
  await page.goto('/themes/bauhaus');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${new URL(baseURL).origin}/`);
});

// Themes that open their stylesheet with a Google Fonts @import. CSS drops an
// @import that is not the first rule of its sheet, so anything the Worker adds
// to a theme's <style> ahead of it turns the theme's typefaces off without a
// trace (no error, no request) — check the rule survives and is acted on.
const themesDir = fileURLToPath(new URL('../themes', import.meta.url));
const FONT_THEMES = readdirSync(themesDir).filter((f) => f.endsWith('.html'))
  .filter((f) => readFileSync(`${themesDir}/${f}`, 'utf8').includes("@import url('https://fonts.googleapis.com/"))
  .map((f) => f.replace(/^\d+-/, '').replace(/\.html$/, ''));

test('themes that import web fonts actually load them', async ({ page, external }) => {
  expect(FONT_THEMES.length).toBeGreaterThan(0);
  for (const id of FONT_THEMES) {
    external.length = 0;
    await page.goto(`/themes/${id}`);
    const imports = await page.evaluate(() => [...document.styleSheets]
      .flatMap((sheet) => [...sheet.cssRules])
      .filter((rule) => rule instanceof CSSImportRule).map((rule) => rule.href));
    expect(imports, id).toHaveLength(1);
    expect(external, id).toContain(imports[0]);
  }
});

// Printed length of every theme, as Chromium paginates it (the same engine
// renders the downloadable PDFs). A theme that grows past its page count gets
// content cut at the page edge, or a blank extra page for a few stray pixels.
// Seven themes are two-page layouts; everything else is one A4 page.
const TWO_PAGE_THEMES = ['swiss-minimal', 'executive-serif', 'warm-minimal', 'mono-grid', 'indigo-cards', 'copper-lineart', 'aqua-dashboard'];
const ALL_THEMES = ['navy', ...readdirSync(themesDir).filter((f) => f.endsWith('.html')).sort()
  .map((f) => f.replace(/^\d+-/, '').replace(/\.html$/, ''))];

test('every theme prints to its intended number of A4 pages', async ({ page }) => {
  test.setTimeout(120_000);
  const pages = {};
  for (const id of ALL_THEMES) {
    await page.goto(id === 'navy' ? '/' : `/themes/${id}`);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const pdf = (await page.pdf({ printBackground: true, preferCSSPageSize: true })).toString('latin1');
    pages[id] = Number(pdf.match(/\/Count (\d+)/)?.[1]);
  }
  expect(pages).toEqual(Object.fromEntries(ALL_THEMES.map((id) => [id, TWO_PAGE_THEMES.includes(id) ? 2 : 1])));
});

// Structure a screen-reader user navigates by, checked on the rendered page of
// every theme: headings never skip a level going down (a sidebar's sections
// may come before the name in source order), and no text sits outside a landmark (banner, main, a labelled
// region, …) where landmark navigation would step over it.
test('every theme has an unbroken heading outline and all content in landmarks', async ({ page }) => {
  test.setTimeout(120_000);
  const problems = {};
  for (const id of ALL_THEMES) {
    await page.goto(id === 'navy' ? '/' : `/themes/${id}`);
    const found = await page.evaluate(() => {
      const out = [];
      const levels = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')]
        .map((h) => Number(h.getAttribute('aria-level') ?? h.tagName.slice(1)));
      levels.forEach((level, i) => {
        if (i > 0 && level > levels[i - 1] + 1) out.push(`heading level jumps from ${levels[i - 1]} to ${level}`);
      });

      const LANDMARKS = 'main,[role="main"],header,[role="banner"],nav,[role="navigation"],aside,[role="complementary"],' +
        'footer,[role="contentinfo"],[role="region"][aria-label]';
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const el = node.parentElement;
        if (!node.textContent.trim() || el.closest('script,style,[aria-hidden="true"]')) continue;
        if (!el.closest(LANDMARKS)) out.push(`outside landmarks: "${node.textContent.trim().slice(0, 40)}"`);
      }
      return out;
    });
    if (found.length) problems[id] = found;
  }
  expect(problems).toEqual({});
});

test('themes gallery lists every theme', async ({ page }) => {
  const resp = await page.goto('/themes');
  expect(resp?.status()).toBe(200);
  await expect(page).toHaveTitle('Aswin — Resume themes');
  await expect(page.locator('li a.card')).toHaveCount(THEME_COUNT);
  await expect(page.locator('li a.pdf').first()).toHaveAttribute('href', '/Aswin_Resume.pdf');
});

test('gallery shows a live, scaled thumbnail of every theme', async ({ page, external }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/themes');
  const frames = page.locator('li .thumb iframe');
  await expect(frames).toHaveCount(THEME_COUNT);
  await expect(frames.nth(1)).toHaveAttribute('src', '/themes/swiss-minimal?preview');

  // Decoration for the link under it: sandboxed, lazy, hidden from assistive
  // tech and the tab order, and the card's link is what a click lands on.
  const first = page.locator('li').first();
  const frame = first.locator('iframe');
  await expect(frame).toHaveAttribute('sandbox', '');
  await expect(frame).toHaveAttribute('loading', 'lazy');
  await expect(frame).toHaveAttribute('tabindex', '-1');
  await expect(first.locator('.thumb')).toHaveAttribute('aria-hidden', 'true');
  const hit = await first.locator('.thumb').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.className;
  });
  expect(hit).toBe('card');

  // An A4 sheet scaled to exactly fill the card's width.
  const box = await first.locator('.thumb').evaluate((el) => {
    const t = el.getBoundingClientRect();
    const f = el.querySelector('iframe').getBoundingClientRect();
    return { thumb: t.width, frame: f.width, ratio: t.height / t.width };
  });
  expect(Math.abs(box.frame - box.thumb)).toBeLessThan(1);
  expect(box.ratio).toBeCloseTo(1123 / 794, 1);

  // The preview is the theme itself: content and photo, none of the web chrome.
  const preview = page.frameLocator('li:first-child iframe');
  await expect(preview.locator('.name')).toHaveText('ASWIN');
  await expect.poll(() => preview.locator('img.photo').evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(preview.locator('#topbar')).toHaveCount(0);
  expect(external.filter((u) => new URL(u).hostname === 'support.aswincloud.com')).toEqual([]);

  // Thumbnails further down load once scrolled to.
  await page.locator('li').last().scrollIntoViewIfNeeded();
  await expect(page.frameLocator('li:last-child iframe').locator('[aria-level="1"]')).toHaveText('ASWIN');
});

test('the PDF link on a gallery card is not covered by the card link', async ({ page }) => {
  await page.goto('/themes');
  const pdf = page.locator('li a.pdf').nth(1);
  await expect(pdf).toHaveAttribute('href', '/themes/swiss-minimal/Aswin_Resume.pdf');
  const hit = await pdf.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
  });
  expect(hit).toBe(true);
});

test('support widget is wired up (against a local stub)', async ({ page, external }) => {
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => window.__chatwootRun?.baseUrl)).toBe('https://support.aswincloud.com');
  expect(await page.evaluate(() => window.__chatwootRun.websiteToken)).toBeTruthy();
  expect(external.some((u) => u.startsWith('https://support.aswincloud.com/packs/js/sdk.js'))).toBe(true);
});

test.describe('mobile viewport', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  for (const path of ['/', '/themes', '/themes/bauhaus', '/themes/cobalt-banner']) {
    test(`${path} does not overflow horizontally`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator(path === '/themes' ? 'header' : '#topbar')).toBeVisible();
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    });
  }
});
