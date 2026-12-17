/**
 * @file e2e/pdf.spec.js
 * @description build.sh renders resume.html to Aswin_Resume.pdf with a
 * headless Chromium. Run it with Playwright's own Chromium and check the
 * output is a real, non-empty PDF. resume.html loads no remote resources
 * (fonts and photo are local), so this step needs no network either.
 */
import { test, expect, chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pdfPath = join(root, 'Aswin_Resume.pdf');

test('build.sh produces a non-empty PDF', async () => {
  test.setTimeout(90_000);
  rmSync(pdfPath, { force: true });
  execFileSync('bash', [join(root, 'build.sh')], {
    cwd: root,
    env: { ...process.env, BROWSER: chromium.executablePath() },
    stdio: 'pipe',
    timeout: 80_000,
  });
  const size = statSync(pdfPath).size;
  expect(size).toBeGreaterThan(10_000);
  const bytes = readFileSync(pdfPath);
  expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(bytes.subarray(-1024).toString('latin1')).toContain('%%EOF');
});

test('build.sh renders a theme file with its photo', async () => {
  test.setTimeout(90_000);
  rmSync(pdfPath, { force: true });
  execFileSync('bash', [join(root, 'build.sh'), join(root, 'themes', '07-bauhaus.html')], {
    cwd: root,
    env: { ...process.env, BROWSER: chromium.executablePath() },
    stdio: 'pipe',
    timeout: 80_000,
  });
  expect(readFileSync(pdfPath).subarray(0, 5).toString('latin1')).toBe('%PDF-');
  // The photo is by far the largest thing in the file: without it (it used to
  // resolve relative to themes/ and go missing) the PDF is well under 100 KB.
  expect(statSync(pdfPath).size).toBeGreaterThan(300_000);
});
