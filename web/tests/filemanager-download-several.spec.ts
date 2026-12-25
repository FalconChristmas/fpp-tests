import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';

// File Manager's Download with several files selected (DownloadFiles() in
// fpp.js): each one is opened by its own address.  A name with a character
// that means something in an address must still lead to that file.

test.skip(!container, "puts files in the run-web.sh container's media");

const DIR = '/home/fpp/media/music';
const FILES = ['fpp-tests-dl plain.mp3', 'fpp-tests-dl 100% #2 & more?.mp3'];

test.beforeEach(() => {
  for (const f of FILES) inPlayer('sh', '-c', 'printf %s "content of $1" > "$0/$1"', DIR, f);
});
test.afterEach(() => {
  for (const f of FILES) inPlayer('rm', '-f', `${DIR}/${f}`);
});

const row = (page: Page, name: string) =>
  page.locator('#tblMusic tbody tr').filter({ has: page.locator('td', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });

test('Download with two files selected gets both, whatever is in their names', async ({ page, request }) => {
  // Caught, so the browser saves nothing.
  await page.addInitScript(() => {
    (window as any).__fppTestsOpened = [];
    window.open = ((url: string) => { (window as any).__fppTestsOpened.push(new URL(url, document.baseURI).href); return null; }) as typeof window.open;
  });
  await page.goto('/filemanager.php#tab-audio');
  await page.locator('#tab-audio-tab').click();
  await row(page, FILES[0]).click();
  await row(page, FILES[1]).click({ modifiers: ['ControlOrMeta'] });
  await expect(page.locator('#tblMusic tr.selectedEntry')).toHaveCount(2);
  await page.locator('#btnDownloadMusic').click();
  const opened: string[] = await page.evaluate(() => (window as any).__fppTestsOpened);
  expect(opened).toHaveLength(2);
  const got: string[] = [];
  for (const url of opened) {
    const r = await request.get(url);
    expect(r.ok(), `${url}: ${r.status()}`).toBe(true);
    got.push(await r.text());
  }
  expect(got.sort()).toEqual(FILES.map((f) => `content of ${f}`).sort());
});
