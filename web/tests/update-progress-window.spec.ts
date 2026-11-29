import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';

// The update progress window any page can open (js/fpp-update.js
// openUpdateProgress): "View progress" on the update banner, or the header's
// spinner, shows the running update's log from
// logs/fpp_system_upgrades.log, polled every 3 s, with the stage in its
// title.  Hide leaves the update running and the banner up; once the run
// ends the window says how, and Close is let through.  The run is the log's
// START, stage and FINISH lines (update-activity.spec.ts): no update runs.

test.skip(!container, 'writes the update log in the run-web.sh container');

const LOG = '/home/fpp/media/logs/fpp_system_upgrades.log';
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const line = (text: string) => `${stamp()} [fpp-update master] ${text}`;
function append(...texts: string[]) {
  inPlayer('sh', '-c', `mkdir -p $(dirname ${LOG}) && printf '%s\\n' "$@" >> ${LOG}`, 'sh', ...texts.map(line));
}
const logLines = () => inPlayer('cat', LOG).replace(/\n$/, '').split('\n');

test.beforeEach(() => inPlayer('rm', '-f', LOG));
test.afterEach(() => inPlayer('rm', '-f', LOG));

const flag = (page: Page) => page.locator('#updateInProgressFlag');
const dialog = (page: Page) => page.locator('#fppUpdateProgress');
const text = (page: Page) => page.locator('#fppUpdateProgressText');
const title = (page: Page) => dialog(page).locator('.modal-title');

// Requests for the window's log (logTail=1) and for the banner's own poll.
function polls(page: Page) {
  const seen = { tail: 0, plain: 0 };
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname !== '/api/system/updateActivity') return;
    if (u.searchParams.get('logTail') === '1') seen.tail++; else seen.plain++;
  });
  return seen;
}

test('View progress shows the running update\'s log as it grows, and Hide leaves the update and its banner', async ({ page }) => {
  append('===== fpp-update START: master =====', '===== Building FPP =====', 'compiling fppd.o');
  const seen = polls(page);
  await page.goto('/index.php');
  await expect(flag(page)).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#updateInProgressFlagText')).toContainText('Building FPP');
  await expect(page.locator('#navbarUpdateInProgress')).toBeVisible();

  await page.locator('#updateInProgressViewBtn').click();
  await expect(dialog(page)).toBeVisible();
  await expect(text(page)).toHaveValue(logLines().join('\n') + '\n');
  await expect(title(page)).toHaveText('FPP Update — Building FPP');
  await expect(page.locator('#fppUpdateProgressCloseButton'), 'no way out but Hide while it runs').toBeDisabled();

  // The window keeps up with the log.
  append('===== Installing =====', 'copying files');
  await expect(text(page)).toHaveValue(logLines().join('\n') + '\n', { timeout: 10_000 });
  await expect(title(page)).toHaveText('FPP Update — Installing');

  await page.locator('#fppUpdateProgressHideButton').click();
  await expect(dialog(page)).toBeHidden();
  await expect(flag(page), 'the update is still running').toBeVisible();
  // Hidden, the window stops polling for the log; the banner's own poll
  // (every 5 s) goes on.
  const tails = seen.tail;
  const plain = seen.plain;
  await expect.poll(() => seen.plain, { timeout: 15_000 }).toBeGreaterThanOrEqual(plain + 2);
  expect(seen.tail).toBe(tails);

  // The header's spinner opens it again, on the same run.
  await page.locator('#navbarUpdateInProgressLink').click();
  await expect(dialog(page)).toBeVisible();
  await expect(text(page)).toHaveValue(/copying files/);
});

// As a run ends: the script's FINISH with its exit code, then the page's
// verdict as a stage of its own.
for (const [rc, verdict] of [[0, 'Upgrade Complete'], [3, 'Upgrade Failed']] as [number, string][]) {
  const outcome = rc === 0 ? 'complete' : 'failed';
  test(`a run that ${rc === 0 ? 'finishes' : 'fails'} while its window is open says so there, in a toast and in the banner, and lets the window close`, async ({ page }) => {
    append('===== fpp-update START: master =====', '===== Building FPP =====');
    await page.goto('/index.php');
    await expect(flag(page)).toBeVisible({ timeout: 15_000 });
    await page.locator('#updateInProgressViewBtn').click();
    await expect(title(page)).toHaveText('FPP Update — Building FPP');
    // The header's version is redrawn from the version now installed.
    await page.route((u) => u.pathname === '/api/system/info' && u.searchParams.get('simple') === '1',
      (r) => r.fulfill({ json: { Version: '10.3-12-gabcdef', Branch: 'master' } }));
    append(`===== fpp-update FINISH: master (rc=${rc}) =====`, `===== ${verdict} =====`);
    const close = page.locator('#fppUpdateProgressCloseButton');
    await expect(close).toBeEnabled({ timeout: 15_000 });
    await expect(close).toHaveText('Close');
    await expect(title(page)).toHaveText(`FPP Update — ${verdict}`);
    await expect(text(page)).toHaveValue(new RegExp(`FINISH: master \\(rc=${rc}\\)`));
    await expect(page.locator('#jGrowl')).toContainText(`FPP Update ${outcome}.`);
    await expect(page.locator('#updateInProgressFlagText')).toHaveText(`FPP Update ${outcome}`);
    await expect(flag(page).locator('i').first()).toHaveClass(rc === 0 ? /fa-check-circle/ : /fa-exclamation-triangle/);
    await expect(page.locator('#navbarUpdateInProgress'), 'the spinner goes with the run').toBeHidden();
    await expect(page.locator('.versionHead')).toHaveText('v10.3-12-gabcdef (master branch)');
  });
}

test('the window opened with no update running shows the last run\'s log, closeable at once', async ({ page }) => {
  append('===== fpp-update START: master =====', '===== Building FPP =====', 'all done here',
    '===== fpp-update FINISH: master (rc=0) =====');
  await page.goto('/index.php');
  await page.waitForFunction(() => typeof (window as any).openUpdateProgress === 'function');
  await expect(flag(page), 'a run that ended before the page opened has no banner').toBeHidden();
  await page.evaluate(() => (window as any).openUpdateProgress());
  await expect(text(page)).toHaveValue(logLines().join('\n') + '\n');
  await expect(page.locator('#fppUpdateProgressCloseButton')).toBeEnabled();
  await expect(page.locator('#jGrowl .jGrowl-notification', { hasText: 'FPP Update complete' }), 'no toast for a run not seen').toHaveCount(0);
});

test('Dismiss hides a running update\'s banner on this browser through a reload, and a new run shows it again', async ({ page }) => {
  append('===== fpp-update START: master =====', '===== Building FPP =====');
  await page.goto('/index.php');
  await expect(flag(page)).toBeVisible({ timeout: 15_000 });
  const runId = await page.evaluate(() => (window as any).fppUpdateActivity.runId);
  await page.locator('#updateInProgressDismissBtn').click();
  await expect(flag(page)).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem('fppUpdateDismissedRunId'))).toBe(runId);
  await page.reload();
  await page.waitForFunction(() => (window as any).fppUpdateActivity?.inProgress === true, null, { timeout: 15_000 });
  await expect(flag(page)).toBeHidden();
  // The header spinner is never dismissed: it is the way back to the log.
  await expect(page.locator('#navbarUpdateInProgress')).toBeVisible();

  append('===== fpp-update FINISH: master (rc=0) =====');
  append('===== fpp-update START: v10.3 =====', '===== Building FPP =====');
  await expect(flag(page)).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => (window as any).fppUpdateActivity.runId)).not.toBe(runId);
});
