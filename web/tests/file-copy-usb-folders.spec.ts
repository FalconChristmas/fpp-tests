import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// A File Copy restore from a USB drive: the folder list is the one of the
// drive picked, so what is restored is what the page shows.  With two drives
// in, a list left over from the other one restores the wrong folder, or
// nothing.  copystorage.php and the drives are stubbed; the request the page
// makes is what is checked.

const DRIVES = [
  { name: 'sdy1', vendor: 'fpp-tests', model: 'Stick', size: 16 },
  { name: 'sdz1', vendor: '', model: 'Other', size: 32 },
];

async function open(page: Page, lists: Record<string, string[] | number>) {
  // Changing a select saves it as a setting; the player's own are left alone.
  await page.route((u) => u.pathname.includes('/api/settings/'),
    (route) => route.request().method() === 'GET' ? route.continue() : route.fulfill({ json: { status: 'OK' } }));
  await page.route((u) => u.pathname.endsWith('/api/backups/devices') && !u.searchParams.has('ip'),
    (route) => route.fulfill({ json: DRIVES }));
  await page.route((u) => /\/api\/backups\/list\/sd/.test(u.pathname), (route) => {
    const list = lists[route.request().url().split('/').pop()!];
    return typeof list === 'number' ? route.fulfill({ status: list, body: 'fpp-tests' }) : route.fulfill({ json: list });
  });
  await page.goto('/backup.php');
  await page.click('#backups-fileCopy-tab');
  await expect(page.locator('#backup\\.USBDevice option')).toHaveText(['sdy1 - fpp-tests  Stick - 16GB', 'sdz1 -  Other - 32GB'], { timeout: 15_000 });
}

const folders = (page: Page) => page.locator('#backup\\.PathSelect option');
const copy = (page: Page) => page.locator('#backupCopyBtn');

test('picking another USB drive lists that drive\'s folders, and the restore is of the one picked', async ({ page }) => {
  await open(page, { sdy1: ['/', 'Show2025'], sdz1: ['/', 'Show2026'] });
  await page.selectOption('#backup\\.USBDevice', 'sdy1');
  await page.selectOption('#backup\\.Direction', 'FROMUSB');
  await expect(folders(page)).toHaveText(['/', 'Show2025']);
  await page.selectOption('#backup\\.USBDevice', 'sdz1');
  await expect(folders(page), 'the other drive\'s folders').toHaveText(['/', 'Show2026']);

  let asked = '';
  await page.route((u) => u.pathname.includes('copystorage.php'), (route) => {
    asked = route.request().url();
    return route.fulfill({ contentType: 'text/plain', body: 'stub\n' });
  });
  await page.selectOption('#backup\\.PathSelect', 'Show2026');
  page.once('dialog', (d) => d.accept());
  await expect(copy(page)).toBeEnabled();
  await copy(page).click();
  await expect.poll(() => asked).not.toBe('');
  const q = new URL(asked).searchParams;
  expect([q.get('direction'), q.get('storageLocation'), q.get('path')]).toEqual(['FROMUSB', 'sdz1', 'Show2026']);
});

test.describe('a drive that cannot be listed', () => {
  test('leaves no folder to restore from, and Copy is refused', async ({ page }) => {
    await open(page, { sdy1: ['/', 'Show2025'], sdz1: 500 });
    let copies = 0;
    await page.route((u) => u.pathname.includes('copystorage.php'), (route) => {
      copies++;
      return route.fulfill({ contentType: 'text/plain', body: 'stub\n' });
    });
    page.on('dialog', (d) => d.accept());
    await page.selectOption('#backup\\.USBDevice', 'sdy1');
    await page.selectOption('#backup\\.Direction', 'FROMUSB');
    await expect(folders(page)).toHaveText(['/', 'Show2025']);
    await page.selectOption('#backup\\.USBDevice', 'sdz1');
    await expect(folders(page), 'a folder, or "Loading...", is still offered').toHaveCount(0);
    await expect(copy(page)).toBeEnabled();
    await copy(page).click();
    await expect(page.locator('.modal.show', { hasText: 'No path specified' })).toBeVisible();
    expect(copies, 'a copy was started').toBe(0);
  });
});

// Regression: fpp 4daaba50c.  The copy script takes no such name (shell-input-refused.spec.ts); cut at the
// "&", the copy went to another folder and nobody was told.
test('a backup folder with "&" in its name is asked for whole', async ({ page }) => {
  await open(page, { sdy1: ['/'], sdz1: ['/'] });
  let asked = '';
  await page.route((u) => u.pathname.includes('copystorage.php'), (route) => {
    asked = route.request().url();
    return route.fulfill({ contentType: 'text/plain', body: 'stub\n' });
  });
  await page.selectOption('#backup\\.Direction', 'TOUSB');
  await page.fill('#backup\\.Path', 'Lights&Music');
  await expect(copy(page)).toBeEnabled();
  await copy(page).click();
  await expect.poll(() => asked).not.toBe('');
  expect(new URL(asked).searchParams.get('path')).toBe('Lights&Music');
});

// Regression: fpp 4daaba50c.  The folder list was built from the names as they are, so "Dad's" ended at the
// quote: picking it restored the folder "Dad".
test('a folder with an apostrophe in its name is listed, and restored from, whole', async ({ page }) => {
  await open(page, { sdy1: ['/', 'Dad', "Dad's"], sdz1: ['/'] });
  await page.selectOption('#backup\\.USBDevice', 'sdy1');
  await page.selectOption('#backup\\.Direction', 'TOUSB');
  const typed = page.locator('#usbDirectories option');
  await expect(typed).toHaveCount(3);
  expect(await typed.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value)), 'suggested for a backup').toEqual(['/', 'Dad', "Dad's"]);

  await page.selectOption('#backup\\.Direction', 'FROMUSB');
  await expect(folders(page)).toHaveText(['/', 'Dad', "Dad's"]);
  let asked = '';
  await page.route((u) => u.pathname.includes('copystorage.php'), (route) => {
    asked = route.request().url();
    return route.fulfill({ contentType: 'text/plain', body: 'stub\n' });
  });
  await page.selectOption('#backup\\.PathSelect', { label: "Dad's" });
  page.once('dialog', (d) => d.accept());
  await expect(copy(page)).toBeEnabled();
  await copy(page).click();
  await expect.poll(() => asked).not.toBe('');
  expect(new URL(asked).searchParams.get('path')).toBe("Dad's");
});
