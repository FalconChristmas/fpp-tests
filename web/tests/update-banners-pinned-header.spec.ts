import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The pinned table header (Zebra Pin) and floatThead's cloned header work out
// where the table is when they are set up.  The update banners sit above the
// page's content and come and go long after that: the update check answers on
// a timer, and while an update runs its progress banner shows and the
// "update available" banner is hidden.  When one moves the table and nothing
// re-measures, the clone covers the buttons at the top of the page (#3241).
//
// #3243 re-measured from the update-available handler and from a check of
// whether the progress or rebuild banner was showing; it missed the
// update-available banner being hidden by an update in progress, and
// re-measured on every status event whether or not anything had moved.
// Regression: fpp 3ba52ace4 ("fix(ui): re-measure the pinned headers whenever
// the top banners change height").

const HEADER = '.tableTabPageHeader:visible';
const RUN = 'fpp-tests-banner-run';

async function layout(page: Page) {
  return page.evaluate((sel) => {
    const $ = (window as any).$;
    const el = $(sel).first();
    return {
      top: el.offset().top as number,
      spacing: ($('.header').css('position') == 'fixed' ? $('.header').outerHeight(true) : 0) as number,
    };
  }, HEADER);
}

async function pinnedAt(page: Page, y: number) {
  await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), y);
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(Math.round(y));
  // Zebra Pin acts on the scroll event.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return page.locator(HEADER).first().evaluate((el) => el.classList.contains('Zebra_Pin'));
}

// The table header pins exactly where it now is: not just short of it, and
// just past it.  Polled, because the re-measure may land a moment after the
// banner changes; it never lands if nothing re-measures.
async function toTop(page: Page) {
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await expect(page.locator(HEADER).first()).not.toHaveClass(/Zebra_Pin/);
}

async function expectPinnedWhereItIs(page: Page, what: string) {
  await expect.poll(async () => {
    // Measured unpinned: a pinned header's offset is the scroll position.
    await toTop(page);
    const { top, spacing } = await layout(page);
    return [await pinnedAt(page, top - spacing - 5), await pinnedAt(page, top - spacing + 5)];
  }, { message: `${what}: the table header pins where it was before`, timeout: 5_000 }).toEqual([false, true]);
  await toTop(page);
}

function render(page: Page, inProgress: boolean, n: number) {
  return page.evaluate(({ inProgress, n, run }) => (window as any).FPPUpdate_Render({
    status: 'OK', inProgress, op: 'fpp-update', target: '', kind: 'FPP Update', runId: run,
    stage: 'Building FPP', logUpdatedAt: 1e10 + n, logSize: n, stale: false,
  }), { inProgress, n, run: RUN });
}

function updateStatus(page: Page, available: boolean) {
  return page.evaluate((available) => (window as any).$(document).trigger('fpp:updateStatusChanged', [{
    branchUpgradeAvailable: available, isMajorVersionUpgrade: false,
    branchUpgradeTarget: 'v99.9', branchUpgradeVersion: '99.9',
  }]), available);
}

test('the table header is re-measured when an update banner comes, goes or is replaced', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route((url) => url.origin !== origin, (route) => route.abort());
  // The real update check never answers, so only this test moves the banners.
  await page.route('**/api/system/updateStatus*', () => {});

  await page.setViewportSize({ width: 1400, height: 600 });
  await page.goto('/channeloutputs.php');
  await expect(page.locator(HEADER).first()).toBeVisible();
  await page.waitForFunction(() => !!(window as any).zp_tablePageHeader);
  await page.evaluate(() => { document.body.style.paddingBottom = '3000px'; });

  // An update starts: its progress banner shows.
  await render(page, true, 1);
  await expect(page.locator('#updateInProgressFlag')).toBeVisible();
  await expectPinnedWhereItIs(page, 'progress banner shown');

  // The update check answers during it, and its handler shows the
  // update-available banner too...
  await updateStatus(page, true);
  await expect(page.locator('#upgradeFlag')).toBeVisible();
  await expectPinnedWhereItIs(page, 'update-available banner shown');

  // ...which the next progress render hides again, the progress banner still up.
  await render(page, true, 2);
  await expect(page.locator('#upgradeFlag')).toBeHidden();
  await expect(page.locator('#updateInProgressFlag')).toBeVisible();
  await expectPinnedWhereItIs(page, 'update-available banner hidden by the update');

  // A status event that changes nothing re-measures nothing: each re-measure
  // tears down and rebuilds the pin and every floating header.  Two that
  // change nothing, then one that shows a banner: once the table header pins
  // where that put it, exactly one re-measure has run.
  await page.evaluate(() => {
    const w = window as any;
    w.__fppTestsRemeasures = 0;
    const orig = w.common_ViewPortChange;
    w.common_ViewPortChange = function (...args: unknown[]) {
      w.__fppTestsRemeasures++;
      return orig.apply(this, args);
    };
  });
  await updateStatus(page, false);
  await updateStatus(page, false);
  await expect(page.locator('#upgradeFlag')).toBeHidden();
  await updateStatus(page, true);
  await expect(page.locator('#upgradeFlag')).toBeVisible();
  await expectPinnedWhereItIs(page, 'update-available banner shown again');
  expect(await page.evaluate(() => (window as any).__fppTestsRemeasures), 're-measured with nothing moved').toBe(1);
});
