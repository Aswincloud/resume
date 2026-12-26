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

test('themes gallery lists every theme', async ({ page }) => {
  const resp = await page.goto('/themes');
  expect(resp?.status()).toBe(200);
  await expect(page).toHaveTitle('Aswin — Resume themes');
  await expect(page.locator('li a.card')).toHaveCount(THEME_COUNT);
  await expect(page.locator('li a.pdf').first()).toHaveAttribute('href', '/Aswin_Resume.pdf');
});

test('support widget is wired up (against a local stub)', async ({ page, external }) => {
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => window.__chatwootRun?.baseUrl)).toBe('https://support.aswincloud.com');
  expect(await page.evaluate(() => window.__chatwootRun.websiteToken)).toBeTruthy();
  expect(external.some((u) => u.startsWith('https://support.aswincloud.com/packs/js/sdk.js'))).toBe(true);
});

test.describe('mobile viewport', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  for (const path of ['/', '/themes/bauhaus', '/themes/cobalt-banner']) {
    test(`${path} does not overflow horizontally`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator('#topbar')).toBeVisible();
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    });
  }
});
