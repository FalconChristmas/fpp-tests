import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The top menus grow with every plugin that adds an entry.  One longer than
// the window has to scroll to its last entry: inside itself on a wide screen,
// with the whole slide-out drawer on a phone.  The menus are padded here, so
// the tests do not depend on which plugins are installed.

const EXTRA = 14;
const STATUS = '#navbarDropdownMenuLinkStatus';
const CONTENT = '#navbarDropdownMenuLinkContent';
const DRAWER = '#navbarNavDropdown';
const OPEN_MENU = '#fppMenu .dropdown-menu.show';

async function openPage(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto('/credits.php');
  await page.evaluate((n) => {
    for (const id of ['navbarDropdownMenuLinkStatus', 'navbarDropdownMenuLinkContent']) {
      const menu = document.getElementById(id)!.nextElementSibling!;
      for (let i = 1; i <= n; i++) {
        const a = document.createElement('a');
        a.className = 'dropdown-item';
        a.href = '#';
        a.textContent = `Extra entry ${i}`;
        menu.append(a);
      }
    }
  }, EXTRA);
}

const menuBottom = (page: Page) => page.locator(OPEN_MENU).evaluate((e) => e.getBoundingClientRect().bottom);

// Scroll with the wheel, as a user does, over the middle of `sel`.
async function wheelToEnd(page: Page, sel: string) {
  const el = page.locator(sel);
  const box = (await el.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(async () => {
    const left = await el.evaluate((e) => Math.floor(e.scrollHeight - e.clientHeight - e.scrollTop));
    if (left > 0) await page.mouse.wheel(0, left);
    return left;
  }).toBeLessThanOrEqual(0);
}

async function openDrawer(page: Page) {
  await page.locator('.navbar-toggler').click();
  await expect.poll(() => page.locator(DRAWER).evaluate((e) => Math.round(e.getBoundingClientRect().right - window.innerWidth))).toBe(0);
}

test.describe('on a laptop', () => {
  test('a long menu ends inside the window and scrolls to its last entry', async ({ page }) => {
    await openPage(page, 1366, 650);
    await page.locator(STATUS).click();
    await expect.poll(() => menuBottom(page)).toBeLessThanOrEqual(650);
    await wheelToEnd(page, OPEN_MENU);
    await expect(page.locator(OPEN_MENU).getByText(`Extra entry ${EXTRA}`, { exact: true })).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => window.scrollY), 'the page behind scrolled').toBe(0);

    // Straight to another menu, while the first is still open.
    await page.locator(CONTENT).click();
    await expect(page.locator(OPEN_MENU)).toHaveCount(1);
    await expect.poll(() => menuBottom(page)).toBeLessThanOrEqual(650);
  });

  test('an open menu still fits after the window shrinks or a banner appears', async ({ page }) => {
    await openPage(page, 1366, 800);
    await page.locator(STATUS).click();
    await expect.poll(() => menuBottom(page)).toBeLessThanOrEqual(800);
    await page.setViewportSize({ width: 1366, height: 650 });
    await expect.poll(() => menuBottom(page)).toBeLessThanOrEqual(650);

    const top = await page.locator(OPEN_MENU).evaluate((e) => e.getBoundingClientRect().top);
    await page.evaluate(() => {
      const banner = document.createElement('div');
      banner.style.height = '80px';
      document.querySelector('.fppMenuContainer')!.prepend(banner);
    });
    await expect.poll(() => page.locator(OPEN_MENU).evaluate((e) => e.getBoundingClientRect().top)).toBeGreaterThan(top + 40);
    await expect.poll(() => menuBottom(page)).toBeLessThanOrEqual(650);
  });

  test('a menu that fits is not cut short', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/credits.php');
    await page.locator('#navbarDropdownMenuLinkInOut').click();
    await expect.poll(() => page.locator(OPEN_MENU).evaluate((e) => e.scrollHeight - e.clientHeight)).toBe(0);
  });
});

test.describe('on a phone', () => {
  for (const [width, height] of [[390, 664], [844, 390]]) {
    test(`the drawer scrolls to the last entry and the menus below it at ${width}x${height}`, async ({ page }) => {
      await openPage(page, width, height);
      await openDrawer(page);
      await page.locator(STATUS).click();
      await expect(page.locator(OPEN_MENU)).toBeVisible();
      expect(await page.locator(OPEN_MENU).evaluate((e) => e.scrollHeight - e.clientHeight), 'the menu is a scroll box of its own').toBe(0);
      await wheelToEnd(page, DRAWER);
      await expect(page.locator(OPEN_MENU).getByText(`Extra entry ${EXTRA}`, { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(page.locator('#navbarDropdownMenuLinkHelp')).toBeInViewport({ ratio: 1 });
    });
  }

  test('going from a long menu to the next leaves the heading tapped on screen', async ({ page }) => {
    await openPage(page, 390, 664);
    // Safari has no scroll anchoring, which hides the fault in Chromium.
    await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
    await openDrawer(page);
    await page.locator(STATUS).click();
    await wheelToEnd(page, DRAWER);
    await page.locator(CONTENT).click();
    await expect(page.locator(OPEN_MENU)).toHaveCount(1);
    await expect(page.locator(CONTENT)).toBeInViewport({ ratio: 1 });
  });

  for (const width of [320, 360, 390]) {
    test(`the close button stays on screen beside the open drawer at ${width}px`, async ({ page }) => {
      await openPage(page, width, 640);
      await openDrawer(page);
      const toggler = page.locator('.navbar-toggler');
      await expect(toggler).toBeInViewport({ ratio: 1 });
      // The overlay that dims the page covers the button, and closes the drawer.
      const box = (await toggler.boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect.poll(() => page.locator(DRAWER).evaluate((e) => Math.round(e.getBoundingClientRect().left - window.innerWidth))).toBe(0);
    });
  }
});
