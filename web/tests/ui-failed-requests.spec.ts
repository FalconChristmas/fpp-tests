import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { failApi } from './fail-api';

// The page's buttons when the player does not do, or does not answer, what
// they ask for: the user is told, and not left waiting.

const said = (page: Page, text: string | RegExp) => page.locator('.modal.show', { hasText: text });
async function open(page: Page, path = '/about.php') {
  await page.goto(path);
  await page.waitForFunction(() => document.readyState === 'complete');
}

test('a reboot the player refuses is said, and one it takes comes back to the status page', async ({ page }) => {
  // The flags the reboot clears first are the player's own: kept.
  await page.route((u) => /\/api\/settings\/(reboot|restart)Flag$/.test(u.pathname), (r) => r.fulfill({ json: { status: 'OK' } }));
  let status = 500;
  let asked = 0;
  await page.route('**/api/system/reboot', (r) => { asked++; return r.fulfill({ status, json: { status: 'x' } }); });
  await page.clock.install();
  await open(page);
  const reboot = async () => {
    await page.locator('button[name="btnReboot"]').click();
    await page.locator('#RebootButton').click();
    // The page gives the flags a second to be saved.
    await page.clock.runFor(1500);
  };
  await reboot();
  await expect.poll(() => asked).toBe(1);
  await expect(said(page, 'Reboot Command failed')).toBeVisible();
  await expect(page.locator('.jGrowl-notification', { hasText: 'FPP is rebooting' })).toHaveCount(0);

  status = 200;
  await open(page);
  await reboot();
  await expect.poll(() => asked).toBe(2);
  await expect(page.locator('.jGrowl-notification', { hasText: 'FPP is rebooting' }).first()).toBeVisible();
  expect(page.url()).toMatch(/about\.php/);
  await page.clock.runFor(60_000);
  await expect(page).toHaveURL(/index\.php/);
});

test("the footer's FPP Mode says when the mode is not saved, and does not restart fppd", async ({ page }) => {
  const restarts: string[] = [];
  await page.route('**/api/system/fppd/restart**', (r) => { restarts.push(r.request().url()); return r.fulfill({ json: { status: 'OK' } }); });
  await failApi(page, '/api/settings/fppMode', 500, { methods: ['PUT'] });
  await open(page);
  await page.locator('#fppModeDropdownButton').click();
  await page.locator('#fppModeDropdown .dropdown-menu button', { hasText: /^Remote$/ }).click();
  await expect(said(page, /fppMode to remote/)).toBeVisible();
  expect(restarts).toEqual([]);
});

test('a status page that cannot tell the mode says so', async ({ page }) => {
  await page.route((u) => u.pathname === '/api/settings/fppMode', (r) => r.fulfill({ json: { name: 'fppMode' } }));
  await page.goto('/index.php');
  await expect(said(page, 'Mode API returned unexpected value')).toBeVisible();
});

test('a ping and release notes that get no answer say so in their dialog', async ({ page }) => {
  await open(page);
  await failApi(page, (u) => u.pathname.endsWith('/ping.php'), 500);
  await failApi(page, (u) => u.pathname.includes('/api/system/releaseNotes/'), 500);
  await page.evaluate(() => (window as any).PingIP('fpp-tests<b>', 3));
  await expect(page.locator('#pingText')).toHaveText('Error pinging fpp-tests<b>');
  await page.evaluate(() => (window as any).ViewReleaseNotes('10.4'));
  await expect(page.locator('#releaseNotesText')).toHaveText('Error loading release notes.');
});

test('a list of plugin updates that cannot be asked for gives the caller its answer all the same', async ({ page }) => {
  await open(page);
  await failApi(page, '/api/plugin/updateStatus/refresh', 'abort', { methods: ['POST'] });
  const got = await page.evaluate(() => new Promise((resolve) => {
    const out: unknown[] = [];
    (window as any).requestPluginUpdateCheck((state: unknown) => { out.push(state); resolve(out); },
      (started: boolean, why: string) => out.push([started, why]));
  }));
  expect(got).toEqual([[false, 'could not reach FPP'], null]);
});
