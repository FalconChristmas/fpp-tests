import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// Regression: fpp #3241.  The "FPP vX.Y is available for install" banner is
// fetched and shown about 500 ms after a page loads, long after Zebra_Pin and
// floatThead have measured the pinned toolbar and the floating table header.
// The banner pushed the table down but the opaque floatThead clone stayed at
// its old position, covering the Add button at the top of Command Presets and
// Scheduler.  Resizing or refreshing re-measured and brought the button back.
// fpp's fix re-runs the pin/float setup when the banner is shown or hidden.
//
// The update check is held for 1.5 s and then answered with a branch upgrade,
// so the banner arrives after page load and its load-time reflow.  The broken
// layout has to persist for the assertion below to mean anything.

const BRANCH_UPDATE = {
  status: 'OK',
  branchUpgradeAvailable: true,
  branchUpgradeTarget: 'v10.5',
  branchUpgradeVersion: '10.5',
  isMajorVersionUpgrade: false,
  commitUpdateAvailable: false,
  remoteCommit: 'fpp-tests',
  currentBranch: 'v10.4',
  localCommit: 'fpp-tests',
  versionUnknown: false,
  isEndOfLife: false,
  latestMajorVersion: 10,
  checked: true,
};

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route((url) => url.origin !== origin, (route) => route.abort());
  await page.route('**/api/system/updateStatus*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fulfill({ json: BRANCH_UPDATE });
  });
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// What is on top of the Add button's centre: the button itself ("clear"), or
// the floating table header clone that used to cover it.
async function addButtonHit(page: Page): Promise<string> {
  return page.evaluate(() => {
    const button = document.querySelector('.tablePageHeader button.btn-outline-success') as HTMLElement | null;
    if (!button) return 'no Add button';
    const r = button.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return 'Add button has no size';
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!top) return 'no hit element';
    if (top === button || button.contains(top)) return 'clear';
    return `covered by ${(top as HTMLElement).tagName.toLowerCase()}.${(top as HTMLElement).className}`;
  });
}

for (const [path, label] of [
  ['/commandPresets.php', 'Command Presets'],
  ['/scheduler.php', 'Scheduler'],
] as const) {
  test(`the update banner does not cover the Add button on ${label}`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator('.tablePageHeader button.btn-outline-success')).toBeVisible();

    // Control: the right banner really appeared, and the table header is floated.
    await expect(page.locator('#upgradeFlag')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#upgradeFlagText')).toHaveText('FPP v10.5 is available for install');
    await expect(page.locator('.floatThead-container').first()).toBeAttached({ timeout: 15_000 });

    // On the unfixed build this stays "covered by th..." until a resize.
    await expect.poll(() => addButtonHit(page), { timeout: 10_000 }).toBe('clear');
  });
}
