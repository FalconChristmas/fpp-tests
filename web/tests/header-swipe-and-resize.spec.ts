import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// What fpp.js does on a phone or tablet turned round, or swiped across the
// header: the header swaps between its two halves (css .header.swiped).

declare const $: any;

async function swipe(page: Page, from: [number, number], to: [number, number]) {
  await page.evaluate(([a, b]) => {
    const el = document.querySelector('.header')!;
    const at = (p: number[]) => [new Touch({ identifier: 1, target: el, clientX: p[0], clientY: p[1] })];
    el.dispatchEvent(new TouchEvent('touchstart', { touches: at(a), bubbles: true }));
    el.dispatchEvent(new TouchEvent('touchmove', { touches: at(b), bubbles: true }));
    // A finger reports many moves; the first one decides.
    el.dispatchEvent(new TouchEvent('touchmove', { touches: at(b), bubbles: true }));
  }, [from, to]);
}

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, viewport: { width: 400, height: 800 } });
  async function open(page: Page) {
    await page.goto('/about.php');
    await expect(page.locator('body')).toHaveClass(/has-touch/);
    await expect(page.locator('.header')).not.toHaveClass(/swiped/);
  }

  test.describe('the header', () => {
    // The error the next test is about.
    test.use({ allowPageErrors: true });
    test('swiped either way shows its other half', async ({ page }) => {
      await open(page);
      await swipe(page, [300, 20], [200, 25]);
      await expect(page.locator('.header')).toHaveClass(/swiped/);
      await swipe(page, [200, 20], [300, 25]);
      await expect(page.locator('.header')).not.toHaveClass(/swiped/);
      // Up or down is scrolling.
      await swipe(page, [200, 60], [205, 10]);
      await swipe(page, [200, 10], [205, 60]);
      await expect(page.locator('.header')).not.toHaveClass(/swiped/);
    });
  });

  test('swiping the header throws nothing', async ({ page }) => {
    test.fail(true, "SwipeHandler.run() calls .bind() on handleTouchMove()'s result, which is undefined: every move throws (FUTURE.md)");
    await open(page);
    await swipe(page, [300, 20], [200, 25]);
  });
});

test('a page is told when the window goes over a width breakpoint, and only then', async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 900 });
  await page.goto('/about.php');
  await page.waitForFunction(() => document.readyState === 'complete');
  await page.evaluate(() => {
    const w = window as any;
    w.fppTestsSeen = [];
    w.fppTestsOwn = 0;
    w.pageSpecific_ViewPortChange = () => { w.fppTestsOwn++; };
    $(window).on('newViewport', (e: unknown, v: string) => w.fppTestsSeen.push(v));
  });
  const seen = () => page.evaluate(() => (window as any).fppTestsSeen);
  await page.setViewportSize({ width: 1250, height: 900 });
  await page.setViewportSize({ width: 700, height: 900 });
  await expect.poll(seen).toEqual(['sm']);
  await page.setViewportSize({ width: 1300, height: 900 });
  await expect.poll(seen).toEqual(['sm', 'xl']);
  expect(await page.evaluate(() => [(window as any).fppTestsOwn, (window as any).gblCurrentBootstrapViewPort])).toEqual([2, 'xl']);
});
