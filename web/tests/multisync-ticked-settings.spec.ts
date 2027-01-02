import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, playerAddress } from './container';
import { settingInFile } from './settings-file';
import { LOCAL, fppSystem, openMultiSyncPage, systemRow } from './multisync-page';

// The MultiSync page's settings that are ticked on the page itself: which
// private networks its list leaves out, and what Copy Show Files copies.

test.skip(!container, 'reads and restores the player\'s own settings');

const HIDE = { MultiSyncHide10: '10.0.2.21', MultiSyncHide172: '172.16.2.21', MultiSyncHide192: '192.168.2.21' };
const COPY = ['MultiSyncCopySequences', 'MultiSyncCopyEffects', 'MultiSyncCopyMusic', 'MultiSyncCopyVideos',
  'MultiSyncCopyImages', 'MultiSyncCopyEvents', 'MultiSyncCopyScripts', 'CompressMultiSyncTransfers'];
const START = Object.fromEntries([...Object.keys(HIDE), ...COPY].map((k) => [k, k === 'MultiSyncCopySequences' ? '1' : '0']));
const reset = async (request: APIRequestContext) => {
  for (const [k, v] of Object.entries(START)) await request.put(`/api/settings/${k}`, { data: v });
};
test.beforeEach(({ request }) => reset(request));
test.afterEach(({ request }) => reset(request));

test('hiding a private network takes its systems, and only those, off the list for good', async ({ page }) => {
  // 172.32.x.x is not a private network; 172.16-31.x.x is.
  const PUBLIC = '172.32.2.21';
  const stub = { systems: [fppSystem(LOCAL, 'fpptests-local'), fppSystem(PUBLIC, 'fpptests-public'),
    ...Object.values(HIDE).map((ip) => fppSystem(ip, `fpptests-${ip.split('.')[0]}`))] };
  await openMultiSyncPage(page, stub);
  await page.locator('.fppSystemsUiSettingsToggle').click();
  const gone: string[] = [];
  for (const [setting, ip] of Object.entries(HIDE)) {
    await expect(systemRow(page, ip)).toHaveCount(1);
    await page.locator(`#${setting}`).check();
    gone.push(ip);
    await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(5 - gone.length);
    for (const g of gone) await expect(systemRow(page, g)).toHaveCount(0);
    expect(settingInFile(setting)).toBe('1');
  }
  await page.reload();
  await expect(systemRow(page, PUBLIC)).toHaveCount(1);
  await expect(systemRow(page, LOCAL)).toHaveCount(1);
  await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(2);

  // Shown again, they come back without a reload.
  await page.locator('.fppSystemsUiSettingsToggle').click();
  await page.locator('#MultiSyncHide172').uncheck();
  await expect(systemRow(page, HIDE.MultiSyncHide172)).toHaveCount(1);
  await expect(systemRow(page, HIDE.MultiSyncHide10)).toHaveCount(0);
});

test('what Copy Show Files copies is what was ticked on the page', async ({ page, request }) => {
  await openMultiSyncPage(page, { systems: [fppSystem(LOCAL, 'fpptests-local')] });
  await page.selectOption('#multiAction', 'copyFiles');
  await expect(page.locator('#MultiSyncCopySequences')).toBeChecked();
  // Each box the other way round, one at a time: only its own setting moves.
  const want = Object.fromEntries(COPY.map((k) => [k, k === 'MultiSyncCopySequences' ? '1' : '0']));
  for (const k of COPY) {
    want[k] = want[k] === '1' ? '0' : '1';
    const saved = page.waitForResponse((r) => r.url().endsWith(`/api/settings/${k}`) && r.request().method() === 'PUT');
    await page.locator(`#${k}`).setChecked(want[k] === '1');
    expect((await saved).ok()).toBe(true);
    expect(Object.fromEntries(COPY.map((c) => [c, settingInFile(c)])), k).toEqual(want);
  }
  await page.reload();
  await page.selectOption('#multiAction', 'copyFiles');
  for (const k of COPY) await expect(page.locator(`#${k}`)).toBeChecked({ checked: want[k] === '1' });

  // The copy job goes by them (this player's own address refuses rsync at once).
  // `request` has been idle since the setup, about as long as Apache keeps an
  // idle connection (5 s), so the POST can go out just as Apache closes it.
  // maxRetries is for that only (ECONNRESET), not for an answer that is wrong.
  const log = await (await request.post('/streamRemoteJobs.php', {
    maxRetries: 2,
    headers: { 'Content-Type': 'application/json' },
    data: JSON.stringify({ jobs: [{ id: 'c', type: 'copyFiles', ip: playerAddress().ip }] }), timeout: 120_000 })).text();
  const copied = [...log.matchAll(/Syncing (\w+) dir/g)].map((m) => m[1]);
  expect(copied.sort()).toEqual(['effects', 'events', 'images', 'music', 'scripts', 'videos']);
});
