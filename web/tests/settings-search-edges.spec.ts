import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { failApi } from './fail-api';

// The Settings page's search box beyond finding a name (settings-page-tabs
// .spec.ts): help text, leaving it for a tab, and the reload some settings
// make; and a tab that does not load.

async function open(page: Page, path = '/settings.php') {
  await page.goto(path);
  await page.locator('#settingsManagerTabs').waitFor({ state: 'attached', timeout: 15_000 });
  await expect(page.locator('#settingsManagerTabsContent .tab-pane [id$="Row"]').first()).toBeAttached({ timeout: 15_000 });
}
const search = (page: Page) => page.locator('#settingsSearch');
const count = (page: Page) => page.locator('#settingsSearchCount');

test('a word only in the help is found when help is searched as well', async ({ page }) => {
  await open(page);
  await search(page).fill('fpp-tests-zebra');
  await expect(count(page)).toHaveText('0 matches', { timeout: 30_000 });
  await expect(page.locator('#settingsSearchNoResults')).toBeVisible();
  const row = page.locator('#LogLevel_ChannelOutRow');
  await row.evaluate((e) => {
    const tip = document.createElement('span');
    tip.id = 'fpptests_tip';
    tip.setAttribute('data-bs-title', 'About the <b>bold</b> fpp-tests-zebra');
    e.appendChild(tip);
  });
  // The markup in a tip is not part of its words.
  await page.locator('#settingsSearchHelp').check();
  await expect(count(page)).toHaveText('1 match');
  await expect(row).toBeVisible();
  await search(page).fill('<b>bold');
  await expect(count(page)).toHaveText('0 matches');
});

test("a tab's heading in the results opens that tab, and Escape empties the box", async ({ page }) => {
  await open(page);
  await search(page).fill('LogLevel_ChannelOut');
  await expect(count(page)).toHaveText(/^\d+ match/, { timeout: 30_000 });
  await page.locator('.settingsSearchTabHeading button', { hasText: 'Logging' }).click();
  await expect(search(page)).toHaveValue('');
  await expect(page.locator('#settings-logs-tab')).toHaveClass(/active/);
  await expect(page.locator('#settings-logs')).toBeVisible();
  await expect(page.locator('#settings-playback')).toBeHidden();
  await expect(page.locator('.settingsSearchHide')).toHaveCount(0);

  await search(page).fill('LogLevel_ChannelOut');
  await expect(page.locator('#settingsManagerTabs')).toBeHidden();
  await search(page).press('Escape');
  await expect(search(page)).toHaveValue('');
  await expect(page.locator('#settingsManagerTabs')).toBeVisible();
});

test('a setting that reloads the page keeps the search, once', async ({ page }) => {
  await open(page);
  await search(page).fill('LogLevel_ChannelOut');
  await page.locator('#settingsSearchHelp').check();
  await expect(count(page)).toHaveText(/^\d+ match/, { timeout: 30_000 });
  // What PrintSetting has a reloadUI setting call once it is saved.
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => (window as any).reloadSettingsPage())]);
  await expect(search(page)).toHaveValue('LogLevel_ChannelOut');
  await expect(page.locator('#settingsSearchHelp')).toBeChecked();
  await expect(count(page)).toHaveText(/^\d+ match/, { timeout: 30_000 });
  await expect(page.locator('#LogLevel_ChannelOutRow')).toBeVisible();
  await page.reload();
  await expect(page.locator('#settingsManagerTabs')).toBeVisible();
  await expect(search(page)).toHaveValue('');
});

test('a setting shown or hidden by another joins or leaves the results', async ({ page }) => {
  await open(page);
  await search(page).fill('LogLevel_ChannelOut');
  await expect(count(page)).toHaveText('1 match', { timeout: 30_000 });
  const row = page.locator('#LogLevel_ChannelOutRow');
  await row.evaluate((e) => { e.style.display = 'none'; });
  await expect(count(page)).toHaveText('0 matches');
  await row.evaluate((e) => { e.style.display = ''; });
  await expect(count(page)).toHaveText('1 match');
});

test('a tab that does not load says so, and Retry loads it', async ({ page }) => {
  const logs = (u: URL) => u.pathname === '/settings-logs.php';
  await failApi(page, logs, 500);
  await open(page);
  await page.locator('#settings-logs-tab').click();
  const pane = page.locator('#settings-logs');
  await expect(pane).toContainText('Failed to load this settings page.');
  await page.unroute(logs);
  await pane.locator('a', { hasText: 'Retry' }).click();
  await expect(pane.locator('#LogLevel_ChannelOutRow')).toBeVisible();
});
