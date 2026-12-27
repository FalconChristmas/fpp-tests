import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The header's tooltips as the header is redrawn under them, and the icon a
// plugin puts there.  The header is drawn from lastStatusJSON; here with the
// status the test gives it, and the player's own pushes held back.

declare const $: any;

async function open(page: Page, path = '/about.php') {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(path);
  await page.waitForFunction(() => document.readyState === 'complete' && !!(window as any).lastStatusJSON?.status_name);
  await page.evaluate(() => {
    (window as any).triggerStatusChangeFunctions = () => {};
  });
}
const draw = (page: Page, change: Record<string, unknown>) => page.evaluate((c) => {
  const w = window as any;
  w.lastStatusJSON = { ...w.lastStatusJSON, ...c };
  w.RefreshHeaderBar();
}, change);

test("the player's tooltip goes three seconds after the mouse leaves it, unless it is back by then", async ({ page }) => {
  await page.clock.install();
  await open(page);
  await draw(page, { status: 1, status_name: 'playing', current_sequence: 'fpp-tests-one.fseq', current_song: '' });
  const badge = page.locator('#header_player > span');
  const tip = page.locator('.tooltip.show', { hasText: 'fpp-tests-one.fseq' });
  await expect(badge).toContainText('Playing');
  // Opened as a tap on a touch screen does: Bootstrap has no hover to end, and
  // the page's own three seconds are what puts it away.
  const showTip = () => badge.evaluate((e) => (window as any).bootstrap.Tooltip.getInstance(e).show());
  await badge.dispatchEvent('mouseleave');
  await badge.dispatchEvent('mouseenter');
  await showTip();
  await page.clock.fastForward(3300);
  await expect(tip).toBeVisible();
  await badge.dispatchEvent('mouseleave');
  await expect(tip).toBeVisible();
  await expect(tip).toHaveCount(0, { timeout: 5000 });
});

test('no tooltip is left over when the sensors change', async ({ page }) => {
  await open(page);
  const sensor = (label: string) => ({ label, value: 40, valueType: 'Temperature', formatted: '40.0' });
  await draw(page, { sensors: [sensor('fpp-tests CPU: ')] });
  const span = page.locator('#header_sensors .sensorSpan').first();
  await expect(span).toHaveCount(1);
  await span.evaluate((e) => { const T = (window as any).bootstrap.Tooltip; T.getOrCreateInstance(e).show(); });
  await expect(page.locator('.tooltip.show')).toHaveCount(1);
  await draw(page, { sensors: [sensor('fpp-tests CPU: '), sensor('fpp-tests GPU: ')] });
  await expect(page.locator('#header_sensors .sensorSpan')).toHaveCount(2);
  await expect(page.locator('.tooltip')).toHaveCount(0);
});

test("a plugin's icon is animated as it asks, and one with no usable link is just not clickable", async ({ page }) => {
  await open(page);
  const icon = (i: object) => page.evaluate((i) => {
    const $i = (window as any).BuildPluginHeaderIndicator(i).attr('id', 'fppTestsInd').appendTo('body');
    const out = { animation: $i.find('i')[0].style.animation, title: $i.attr('title') };
    $i.trigger('click');
    $i.remove();
    return out;
  }, i);
  const a = await icon({ pluginName: 'fpp-tests', animate: 'fa-beat', link: 'http://[', tooltip: 'fpp-tests tip' });
  expect(a.animation).toMatch(/fa-beat/);
  expect(a.animation).toMatch(/2s/);
  expect(a.animation).toMatch(/infinite/);
  expect(a.title).toBe('fpp-tests tip');
  expect((await icon({ pluginName: 'fpp-tests', animate: 'x;y', link: 'http://[' })).animation).toBe('');
  expect(page.url()).toMatch(/about\.php$/);
});

test("a warning's Fix button is only there for a page of this player", async ({ page }) => {
  await open(page, '/index.php');
  const links = await page.evaluate(() => {
    const w = window as any;
    const draw = w.updateWarnings;
    w.updateWarnings = () => {};
    const urls = ['channeloutputs.php#tab-e131', 'javascript:alert(1)', 'java\tscript:alert(1)', '\u0001javascript:alert(1)', 'https://fpp-tests.invalid/',
      '//fpp-tests.invalid/', '/\\fpp-tests.invalid', '\\\\fpp-tests.invalid', '', 7];
    draw({ warnings: urls.map(String), warningInfo: urls.map((u, i) => ({ id: 0, message: `fpp-tests ${i}`, data: { fixUrl: u, fixText: 'Fix' } })) });
    return $('#warningsDiv li').map((_i: number, li: Element) => `${$(li).text().trim().slice(0, 11)} ${$(li).find('a').attr('href') ?? '-'}`).get();
  });
  expect(links).toEqual(['fpp-tests 0 channeloutputs.php#tab-e131', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => `fpp-tests ${i} -`)]);
});

test('a status with warnings but not their details has them read from the file fppd keeps', async ({ page }) => {
  await open(page, '/index.php');
  await page.route((u) => u.pathname === '/warnings_full.json', (r) => r.fulfill({ json: [{ id: 0, message: 'fpp-tests from the file' }] }));
  const text = await page.evaluate(() => {
    (window as any).updateWarnings({ warnings: ['fpp-tests short'] });
    return $('#warningsDiv').text();
  });
  expect(text).toContain('fpp-tests from the file');
});
