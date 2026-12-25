import { test, expect } from './fixtures';
import type { Page, Route } from '@playwright/test';

// The header's update check when it does not get an answer the first time
// (checkForFppUpdate() in fpp.js): right after a boot the player often has no
// network yet, so it asks once more, and only what it then hears decides
// whether an update is offered.  Both sources, the player's own API and the
// fppstats list it falls back to, are the test's.
// (update-indicator-header.spec.ts and update-check-legacy-fallback.spec.ts:
// answers that arrive.)

const UPDATE = {
  status: 'OK', checked: true, branchUpgradeAvailable: false, branchUpgradeTarget: '', branchUpgradeVersion: '',
  isMajorVersionUpgrade: false, commitUpdateAvailable: true, remoteCommit: 'f00dfeed1', currentBranch: 'fpp-tests',
  localCommit: 'c0ffee012', versionUnknown: false, isEndOfLife: false, latestMajorVersion: 0, forceOsUpgradeAvailable: false,
};
const NOT_CHECKED = { ...UPDATE, checked: false, commitUpdateAvailable: false, remoteCommit: '' };

async function answers(page: Page, first: (r: Route) => Promise<void>, stats: (r: Route) => Promise<void> = (r) => r.abort()) {
  const seen = { api: 0, stats: 0 };
  await page.route('**/api/system/updateStatus**', (r) => (++seen.api === 1 ? first(r) : r.fulfill({ json: UPDATE })));
  await page.route('https://fppstats.falconchristmas.com/**', (r) => { seen.stats++; return stats(r); });
  return seen;
}
const icon = (page: Page) => page.locator('.header #navbarUpdateAvail');

for (const [how, first] of [
  ['that reached no update source', (r: Route) => r.fulfill({ json: NOT_CHECKED })],
  ['the player answered with an error', (r: Route) => r.fulfill({ json: { status: 'ERROR' } })],
  ['that got no answer from the player or fppstats', (r: Route) => r.fulfill({ status: 500, body: 'fpp-tests' })],
] as const) {
  test(`a check ${how} is made again, and the update it then finds is offered`, async ({ page }) => {
    const seen = await answers(page, first);
    await page.goto('/index.php');
    await expect.poll(() => page.evaluate(() => (window as any).FPP_UPDATE_STATE?.answered), { timeout: 15_000 }).toBe(true);
    // Five seconds later.
    await expect(icon(page)).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#navbarUpdateAvailIcon')).toHaveAttribute('title', 'Software update available');
    expect(seen.api).toBe(2);
  });
}

test('a player that cannot tell its own version is offered nothing, and fppstats is not asked', async ({ page }) => {
  // No release branch matches an "Unknown" one, so every one would look like an upgrade.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'FPP_BRANCH', { get: () => 'Unknown', set: () => {}, configurable: false });
  });
  const seen = await answers(page, (r) => r.fulfill({ status: 500, body: 'fpp-tests' }),
    (r) => r.fulfill({ json: { branches: [{ name: 'v99.9', commit: { sha: 'bbbb', date_epoch: 2 } }] } }));
  await page.goto('/index.php');
  await expect.poll(() => page.evaluate(() => (window as any).FPP_UPDATE_STATE?.answered), { timeout: 15_000 }).toBe(true);
  expect(await page.evaluate(() => (window as any).FPP_UPDATE_STATE.versionUnknown)).toBe(true);
  await expect(icon(page)).toBeHidden();
  expect(seen.stats).toBe(0);
});
