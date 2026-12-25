/**
 * @file e2e/content.spec.js
 * @description Every theme carries its own copy of the resume text, so an edit
 * to resume.html (the source of truth) is easy to miss elsewhere. These checks
 * read the theme files directly and fail when a key fact drifts.
 */
import { test, expect } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(join(root, file), 'utf8');
const themeFiles = readdirSync(join(root, 'themes')).filter((f) => f.endsWith('.html')).sort()
  .map((f) => `themes/${f}`);

// Visible text of a theme: body only, tags dropped, whitespace collapsed.
function visibleText(html) {
  return html.slice(html.indexOf('<body>'))
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}
const count = (text, needle) => text.split(needle).length - 1;
const links = (html) => [...new Set(html.split('href="').slice(1).map((s) => s.slice(0, s.indexOf('"'))))]
  .filter((h) => !h.includes('fonts.g')).sort();

const source = read('resume.html');
const sourceText = visibleText(source);
// Job titles and date ranges as written in resume.html's Experience section.
const facts = [...source.matchAll(/<span class="(?:title|meta)">([^<]+)<\/span>/g)].map((m) => m[1].trim());
// The Profile paragraph opens with the seniority ("Senior software engineer
// working …"), so its first sentence is checked too.
const summary = source.slice(source.indexOf('class="summary">') + 'class="summary">'.length);
facts.push(visibleText(`<body>${summary.slice(0, summary.indexOf('. ') + 1)}`).trim());

test('resume.html exposes the facts the themes are checked against', () => {
  expect(facts.length).toBeGreaterThanOrEqual(5);
  expect(facts.at(-1)).toMatch(/^\S.{20,}\.$/);
  expect(links(source).length).toBeGreaterThanOrEqual(5);
});

for (const file of ['resume.html', ...themeFiles]) {
  test(`${file} has one top-level heading (the name) and a main landmark`, () => {
    const html = read(file);
    const h1 = html.split('aria-level="1"').length - 1 + html.split('<h1').length - 1;
    expect(h1, 'level-1 headings').toBe(1);
    expect(html).toMatch(/<[a-z]+ [^>]*role="heading" aria-level="1">ASWIN/);
    expect(html.split('<main').length - 1 + html.split('role="main"').length - 1, 'main landmarks').toBe(1);
  });
}

for (const file of themeFiles) {
  test(`${file} matches resume.html on job titles, dates, profile opening and links`, () => {
    const html = read(file);
    const text = visibleText(html);
    for (const fact of facts) {
      // At least as often as in the source: a title that appears in both the
      // header and the Experience entry must be updated in both.
      expect(count(text, fact), `"${fact}" in ${file}`).toBeGreaterThanOrEqual(count(sourceText, fact));
    }
    expect(links(html)).toEqual(links(source));
  });
}
