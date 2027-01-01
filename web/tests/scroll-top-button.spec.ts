import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The red "Top" button floats at the bottom right of a page that has been scrolled
// and takes it back to the top.

// Counts the page's calls of scrollToTop(): fpp.js makes one 50 ms after the
// page sets up its tabs, which would undo a scroll made before it.
function countScrollsToTop(page: Page) {
  return page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const w = window as any;
    const scrollToTop = w.scrollToTop;
    w.scrollsToTop = 0;
    w.scrollToTop = function (this: unknown, ...args: unknown[]) {
      w.scrollsToTop++;
      return scrollToTop.apply(this, args);
    };
  }));
}

async function openScrollable(page: Page, width: number) {
  await page.setViewportSize({ width, height: 400 });
  await countScrollsToTop(page);
  await page.goto('/settings.php');
  await page.waitForFunction(() => typeof (window as any).scrollToTop === 'function' && document.readyState === 'complete');
  // The page scrolls itself to the top once, shortly after it loads.
  await page.waitForFunction(() => (window as any).scrollsToTop > 0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeGreaterThan(200);
}

for (const [label, width] of [['wide', 1280], ['small', 800]] as const) {
  test(`the Top button shows once a ${label} window is scrolled and takes the page back to the top`, async ({ page }) => {
    // Regression: d316e1ee0.  A page scrolled down had no way back up but
    // dragging; the button is hidden at the top, shown past 40px and
    // scrollToTop() resets the scroll.
    // Regression: 70130e768.  The first version hid the button below the
    // 991px wide-menu breakpoint, so a phone or a narrow window never got it.
    // Also 1aab94a92: scrollToTop() sets document.scrollingElement as well,
    // for Safari (Chromium scrolls by documentElement, so this suite cannot
    // see that line).
    await openScrollable(page, width);
    const top = page.locator('#scrollTopButton');
    await expect(top).toBeHidden();

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(top).toBeVisible();

    await top.click();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect(top).toBeHidden();
  });
}

// Whether an element is in the window, and whether the button lies over any part
// of it.
const covered = (page: Page, selector: string) => page.evaluate((sel) => {
  const el = Array.from(document.querySelectorAll<HTMLElement>(sel)).find((e) => e.getClientRects().length > 0)!;
  const a = el.getBoundingClientRect();
  const t = document.querySelector('#scrollTopButton')!.getBoundingClientRect();
  return { inWindow: a.top >= 0 && a.bottom <= innerHeight,
           overlap: a.left < t.right && t.left < a.right && a.top < t.bottom && t.top < a.bottom };
}, selector);

// "See Alert" is the button's text while a restart is asked for: its widest.
async function scrolledWithAlert(page: Page, y: number) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeGreaterThan(200);
  await page.evaluate((to) => {
    const w = window as any;
    w.settings.restartFlag = 1;
    w.setTopScrollText();
    window.scrollTo(0, to);
  }, y);
  await expect(page.locator('#scrollTopButton')).toBeVisible();
  await expect(page.locator('#scrollTopButton')).toHaveText('See Alert');
}

for (const width of [390, 820, 1366]) {
  test(`the Top button is not over the Save that stays at the top of a scrolled page, ${width} px wide`, async ({ page }) => {
    // Regression: 674720b4b9 (#3467).  At the top right it lay over the Save of
    // every page whose buttons stay in view: "See Alert" covered the middle of
    // it, so a tap on Save scrolled the page up and saved nothing.  On a small
    // window it covered the menu button as well.
    await page.setViewportSize({ width, height: 700 });
    await page.route((u) => u.pathname === '/api/configfile/commandPresets.json', (route) => route.fulfill({
      json: { commands: Array.from({ length: 30 }, (_, i) => ({ name: `fpp-tests ${i}`, command: 'Volume Set', args: ['70'],
        multisyncCommand: false, multisyncHosts: '', presetSlot: 0 })) } }));
    await page.goto('/commandPresets.php');
    await expect(page.locator('#tblCommandsBody > tr')).toHaveCount(30);
    await scrolledWithAlert(page, 700);
    const save = 'button[value="Save"]';
    await expect.poll(() => covered(page, save)).toEqual({ inWindow: true, overlap: false });
    if (width < 991) expect(await covered(page, '.navbar-toggler')).toEqual({ inWindow: true, overlap: false });
  });
}
