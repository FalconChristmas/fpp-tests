import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';

// What a page left open says as an update that it did not start, or whose
// dialog was closed, ends (js/fpp-update.js): the "Rebuild required" banner,
// the version in the header, an update cut off by a power failure, and Close
// pressed before the page knows the run is over.  The run is the update log's
// lines (update-activity.spec.ts): no update runs.

test.skip(!container, 'writes the update log in the run-web.sh container');

test.describe.configure({ timeout: 150_000 });

const LOG = '/home/fpp/media/logs/fpp_system_upgrades.log';
const FPPD = '/opt/fpp/src/fppd';
const SAVED = `${FPPD}.fpp-tests-saved`;
const sh = (s: string) => inPlayer('sh', '-c', s);
function append(...texts: string[]) {
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  inPlayer('sh', '-c', `mkdir -p $(dirname ${LOG}) && printf '%s\\n' "$@" >> ${LOG}`, 'sh',
    ...texts.map((t) => `${now} [fpp-update master] ${t}`));
}
const flag = (page: Page) => page.locator('#updateInProgressFlag');
const flagText = (page: Page) => page.locator('#updateInProgressFlagText');
const versionIs = (page: Page, info: () => Record<string, unknown>) =>
  page.route((u) => u.pathname === '/api/system/info' && u.searchParams.get('simple') === '1', (r) => r.fulfill({ json: info() }));

test.beforeEach(() => inPlayer('rm', '-f', LOG));
test.afterEach(() => sh(`rm -f ${LOG}; [ ! -e ${SAVED} ] || mv -f ${SAVED} ${FPPD}`));

test('"Rebuild required" is put away while an update builds, comes back if it leaves no fppd, and goes when one does', async ({ page }) => {
  // The running fppd keeps its own copy of the file.
  sh(`mv ${FPPD} ${SAVED}`);
  await page.goto('/index.php');
  const rebuild = page.locator('#compileFPPDBanner');
  await expect(rebuild).toBeVisible();

  append('===== fpp-update START: master =====', '===== Building FPP =====');
  await expect(rebuild, 'Rebuild is offered on top of a running update').toBeHidden({ timeout: 15_000 });
  append('===== fpp-update FINISH: master (rc=1) =====');
  await expect(flagText(page)).toHaveText('FPP Update failed', { timeout: 15_000 });
  await expect(rebuild, 'nothing offers to build the missing fppd').toBeVisible();

  append('===== fpp-update START: master =====', '===== Building FPP =====');
  await expect(rebuild).toBeHidden({ timeout: 15_000 });
  sh(`mv -f ${SAVED} ${FPPD}`);
  append('===== fpp-update FINISH: master (rc=0) =====');
  await expect(flagText(page)).toHaveText('FPP Update complete', { timeout: 15_000 });
  await expect(rebuild).toHaveCount(0);
});

test('an update that was cut off is said not to have finished, and its log can be read', async ({ page }) => {
  append('===== fpp-update START: master =====', '===== Building FPP =====', 'compiling fppd.o');
  // Nothing has been written for hours and nothing holds the update lock.
  sh(`touch -d '5 hours ago' ${LOG}`);
  await page.goto('/index.php');
  await expect(flagText(page)).toHaveText('Last update did not finish', { timeout: 15_000 });
  await expect(page.locator('#navbarUpdateInProgress'), 'nothing is running').toBeHidden();
  await page.locator('#updateInProgressViewBtn').click();
  await expect(page.locator('#fppUpdateProgressText')).toHaveValue(/compiling fppd\.o/);
  await expect(page.locator('#fppUpdateProgressCloseButton')).toBeEnabled();
});

test('the version in the header follows the update, with the branch only when the version does not say it', async ({ page }) => {
  let info: Record<string, unknown> = {};
  await versionIs(page, () => info);
  await page.goto('/index.php');
  const head = page.locator('.versionHead');
  const before = (await head.textContent())!;
  const update = async (n: number, i: Record<string, unknown>) => {
    info = i;
    append(`===== fpp-update START: run${n} =====`);
    await expect(page.locator('#navbarUpdateInProgress')).toBeVisible({ timeout: 15_000 });
    const asked = page.waitForResponse((r) => r.url().includes('api/system/info?simple=1'), { timeout: 20_000 });
    append(`===== fpp-update FINISH: run${n} (rc=0) =====`);
    await asked;
  };
  // An answer without a version leaves what was there.
  await update(1, { Version: '', Branch: 'master' });
  await expect(flagText(page)).toHaveText('FPP Update complete');
  await expect(head).toHaveText(before);
  await update(2, { Version: '10.4-3-gabcdef', Branch: 'v10.4' });
  await expect(head).toHaveText('v10.4-3-gabcdef');
  await update(3, { Version: '10.4-3-gabcdef', Branch: 'v10' });
  await expect(head).toHaveText('v10.4-3-gabcdef (v10 branch)');
  // The branch the update check compares with moves too.
  expect(await page.evaluate('FPP_BRANCH')).toBe('v10');
});
