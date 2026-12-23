import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// Feature: 570496ccf.
// The WLED Effects tab of the Display Testing page (testing.php): the overlay
// page (www/wled/index.php) in a frame, asked for as /wled/?framed=1.  The
// frame is kept as tall as its content, so that the tab has the page's scroll
// bar and no second one.  The overlay page itself is wled-overlay-page.spec.ts.

const TAB = '#tab-wled-tab';
const overlayPage = (page: Page) => page.frameLocator('#wledFrame');

// A fresh player has no presets file, which is a 404.
async function noPresets(page: Page) {
  await page.route('**/api/configfile/commandPresets.json', (route) => route.fulfill({ json: { commands: [] } }));
}

async function openTab(page: Page) {
  await page.goto('/testing.php');
  await page.locator(TAB).click();
  await expect(overlayPage(page).locator('#modelSummary')).not.toHaveText('Loading...', { timeout: 15_000 });
}

// The frame's inside height, and its document's.
const heights = (page: Page) => page.locator('#wledFrame').evaluate((f: HTMLIFrameElement) => {
  const body = f.contentDocument!.body;
  return { frame: f.clientHeight, content: body.offsetHeight };
});

async function expectFitted(page: Page, what: string) {
  await expect.poll(async () => {
    const h = await heights(page);
    return h.content > 100 && h.frame - h.content;
  }, { message: `${what}: the frame's height less its content's` }).toBe(0);
}

test('the WLED Effects tab loads the overlay page when it is opened, not before', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/wled/') asked.push(r.url()); });
  await page.goto('/testing.php');
  await expect(page.locator(TAB)).toBeVisible({ timeout: 15_000 });
  await page.waitForLoadState('networkidle');
  expect(asked, 'before the tab is opened').toEqual([]);
  await page.locator(TAB).click();
  await expect(overlayPage(page).locator('#modelSelectC')).toBeVisible({ timeout: 15_000 });
  // Going to another tab and back keeps the page that is there.
  await page.locator('#tab-dmx-tab').click();
  await expect(page.locator('#wledFrame')).toBeHidden();
  await page.locator(TAB).click();
  await expect(overlayPage(page).locator('#modelSelectC')).toBeVisible();
  expect(asked).toHaveLength(1);
});

test('the WLED Effects tab is filled after a reload and from a link to it', async ({ page }) => {
  // fpp.js puts the tab in the URL and shows it on the next load before the
  // page's own ready handler runs: the frame then waited for an event that
  // had been and gone, and stayed empty.
  await page.goto('/testing.php#tab-wled');
  await expect(overlayPage(page).locator('#modelSelectC'), 'from a link').toBeVisible({ timeout: 15_000 });
  await page.reload();
  await expect(overlayPage(page).locator('#modelSelectC'), 'after a reload').toBeVisible({ timeout: 15_000 });
  await expectFitted(page, 'after a reload');
});

test('the WLED Effects frame is as tall as what it shows', async ({ page }) => {
  await noPresets(page);
  await openTab(page);
  const frame = overlayPage(page);
  for (const tab of ['tab-color', 'tab-fx', 'tab-presets', 'tab-info']) {
    await frame.locator(`.tablink[data-tab="${tab}"]`).click();
    await expect(frame.locator(`#${tab}`)).toBeVisible();
    await expectFitted(page, tab);
  }
  // An effect's own controls make the page longer.
  await frame.locator('.tablink[data-tab="tab-fx"]').click();
  const before = (await heights(page)).content;
  await frame.locator('#effectList .item', { hasText: 'Bars' }).first().click();
  await expect(frame.locator('#effectForm')).toBeVisible();
  await expectFitted(page, 'with an effect picked');
  expect((await heights(page)).content).toBeGreaterThan(before);
});

test('the mouse wheel over the WLED Effects frame scrolls the page', async ({ page }) => {
  // The overlay page has overscroll-behavior: none for the phone app, which
  // kept the wheel in a frame that has nothing to scroll.
  await page.setViewportSize({ width: 1280, height: 700 });
  await openTab(page);
  await expectFitted(page, 'the Color tab');
  const picker = (await overlayPage(page).locator('#modelSelectC').boundingBox())!;
  await page.mouse.move(picker.x + picker.width / 2, picker.y - 12);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await page.mouse.wheel(0, 300);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
});

test('the overlay page does not poll while its tab is hidden', async ({ page }) => {
  // The page asks every 5 s; the test moves its clock.
  await page.clock.install();
  await openTab(page);
  let asked = 0;
  page.on('request', (r) => {
    if (r.frame() !== page.mainFrame() && r.url().endsWith('/api/overlays/running')) asked++;
  });
  await page.clock.runFor(11_000);
  await expect.poll(() => asked, { message: 'the control: asked while shown' }).toBeGreaterThan(0);
  await page.locator('#tab-dmx-tab').click();
  await expect(page.locator('#wledFrame')).toBeHidden();
  asked = 0;
  await page.clock.runFor(11_000);
  // A request made by now is seen before the answer to this one.
  await overlayPage(page).locator('body').evaluate(() => fetch('../json/info').then((r) => r.text()));
  expect(asked, 'while hidden').toBe(0);
  await page.locator(TAB).click();
  await page.clock.runFor(6_000);
  await expect.poll(() => asked, { message: 'shown again' }).toBeGreaterThan(0);
});

test('a WLED Effects frame that cannot be loaded is not a page error', async ({ page }) => {
  // The browser's error page has no document the page may look at.  The page
  // fixture fails the test on an uncaught error.
  await page.route('**/wled/?framed=1', (route) => route.abort());
  await page.goto('/testing.php');
  const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/wled/?framed=1'));
  const loaded = page.locator('#wledFrame').evaluate((f) => new Promise<void>((done) => {
    f.addEventListener('load', () => setTimeout(done, 100));
  }));
  await page.locator(TAB).click();
  await failed;
  await loaded;
  await expect(page.locator('#tab-wled a[href="wled/"]')).toBeVisible();
});

test('F1 opens the help with the focus in the WLED Effects frame', async ({ page }) => {
  // A key pressed in a frame is not seen by the page around it.
  await openTab(page);
  await overlayPage(page).locator('#hexc').click();
  await page.keyboard.press('F1');
  await expect(page.locator('.modal.show')).toContainText('WLED Effects', { timeout: 15_000 });
});

test('links out of the WLED Effects frame open in the whole window', async ({ page, context }) => {
  await openTab(page);
  const opened = context.waitForEvent('page');
  await page.locator('#tab-wled a[href="wled/"]').click();
  const full = await opened;
  await expect(full).toHaveURL(/\/wled\/$/);
  // On its own the page keeps the bars the phone app has.
  await expect(full.locator('.tab.bot')).toHaveCSS('position', 'fixed');
  await full.close();
  await expect(overlayPage(page).locator('.tab.bot')).toHaveCSS('position', 'static');

  await overlayPage(page).locator('.tablink[data-tab="tab-info"]').click();
  await overlayPage(page).getByRole('link', { name: 'Configure overlay models' }).click();
  await expect(page).toHaveURL(/\/pixeloverlaymodels\.php$/);
});
