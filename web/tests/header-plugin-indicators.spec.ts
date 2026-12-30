import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { MEDIA, PLUGINS, sh } from './plugin-repo';
import { statusPushes } from './waits';

// The header bar's plugin indicators: each installed plugin with an api.php
// can answer /api/plugin/<name>/headerIndicator, GetPluginHeaderIndicators()
// collects the answers into api/system/status, and RefreshHeaderBar draws one
// icon per visible indicator.  Every field of one is the plugin's, so none
// may reach the page as markup or script.
//
// Feature: 02ece870d (the plugin header indicator callback itself): each
// test's control, the plugin's indicator reaching the header, needs it.

test.skip(!container, 'puts plugin directories inside the run-web.sh container');

// Closes the attribute it lands in, if it isn't escaped.
const ATTR = (n: string) => `"><u class=fpptestsinj>${n}</u><i x="`;

const plugins: string[] = [];

// A plugin whose headerIndicator endpoint answers `indicator`.
function indicatorPlugin(name: string, indicator: Record<string, unknown>) {
  plugins.push(name);
  const fn = name.replace(/-/g, '');
  const php = `<?php
function getEndpoints${fn}() {
    return array(array('method' => 'GET', 'endpoint' => 'headerIndicator', 'callback' => '${fn}Header'));
}
function ${fn}Header() {
    return json(json_decode(base64_decode('${Buffer.from(JSON.stringify(indicator)).toString('base64')}'), true));
}
`;
  sh(`mkdir -p '${PLUGINS}/${name}' && echo '${Buffer.from(php).toString('base64')}' | base64 -d > '${PLUGINS}/${name}/api.php'`);
}

test.afterEach(() => {
  sh(`rm -rf ${plugins.splice(0).map((n) => `'${PLUGINS}/${n}'`).join(' ')} ${MEDIA}/tmp/plugin-header-indicators.json`);
});

async function openIndex(page: Page) {
  // The collected indicators are cached for 5 s; start from the plugins above.
  sh(`rm -f ${MEDIA}/tmp/plugin-header-indicators.json`);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/index.php');
}

test("a plugin's header indicator fields stay text", async ({ page }) => {
  // Regression: 1658bb456.  RefreshHeaderBar concatenated the plugin's
  // color, tooltip, icon and animation into the indicator's markup, so each
  // could break out of its attribute into the page.  The indicator comes
  // from a real plugin's api.php, through the real api/system/status.
  indicatorPlugin('fpp-tests-hdr-markup', {
    visible: true,
    tooltip: ATTR('tooltip'),
    icon: `fa-star${ATTR('icon')}`,
    color: `red;${ATTR('color')}`,
    animate: `pulse;${ATTR('animate')}`,
  });
  await openIndex(page);

  const box = page.locator('#header_plugin_indicators');
  const ind = box.locator('.pluginIndicator[data-plugin="fpp-tests-hdr-markup"]');
  // The control: the plugin's indicator reached the header.
  await expect(ind).toHaveCount(1, { timeout: 20_000 });
  await expect(box.locator('.fpptestsinj')).toHaveCount(0);
  // Bootstrap's tooltip takes the title over on hover; it shows it as text.
  await ind.hover();
  await expect(page.locator('.tooltip .tooltip-inner')).toContainText(ATTR('tooltip'));
  await expect(page.locator('.tooltip .fpptestsinj')).toHaveCount(0);
});

test("a plugin's javascript: header link does nothing, and a plain one still opens", async ({ page }) => {
  // Regression: 1658bb456.  The indicator's link went into an inline
  // onclick as window.location.href='<link>', so a javascript: link ran in
  // the page when the icon was clicked.  Now only http(s) links are kept.
  indicatorPlugin('fpp-tests-hdr-js', {
    visible: true, tooltip: 'fpp-tests javascript link', link: 'javascript:window.__fppTestsIndicator=1',
  });
  indicatorPlugin('fpp-tests-hdr-good', {
    visible: true, tooltip: 'fpp-tests plain link', icon: 'fa-star', color: '#00ff00', link: '/about.php',
  });
  const pushes = statusPushes(page);
  await openIndex(page);

  const box = page.locator('#header_plugin_indicators');
  const js = box.locator('.pluginIndicator[data-plugin="fpp-tests-hdr-js"]');
  const good = box.locator('.pluginIndicator[data-plugin="fpp-tests-hdr-good"]');
  await expect(good).toHaveCount(1, { timeout: 20_000 });
  await expect(js).toHaveCount(1);

  await js.click();
  await pushes(2);
  expect(await page.evaluate(() => (window as any).__fppTestsIndicator)).toBeUndefined();
  expect(new URL(page.url()).pathname).toBe('/index.php');

  // The control: a plain link still opens.  (Moved off first: the other
  // icon's tooltip covers this one.)
  await page.mouse.move(0, 500);
  await expect(page.locator('.tooltip')).toHaveCount(0);
  await good.click();
  await expect(page).toHaveURL(/\/about\.php$/);
});

// Open a page whose status polls carry the plugin indicators the test last
// gave, none to begin with; the returned function gives new ones, and polls
// at once rather than in up to 30 s.
async function openWithIndicators(page: Page) {
  let given: object[] = [];
  await page.route('**/api/system/status**', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    return route.fulfill({ response, json: { ...json, pluginHeaderIndicators: given } });
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/about.php');
  // The page's own tooltip setup, which sweeps every title, has run.
  await page.waitForFunction(() => document.readyState === 'complete' && !!(window as any).lastStatusJSON
    && [...document.querySelectorAll('[data-bs-toggle="tooltip"]')].some((e) => (window as any).bootstrap.Tooltip.getInstance(e)));
  return async (indicators: object[]) => {
    given = indicators;
    await page.evaluate(() => (window as any).LoadSystemStatus());
  };
}

test('an indicator that arrives leaves the plain titles on the page alone', async ({ page }) => {
  // Regression: an early commit of fpp#3475 (never on master) made every title
  // on the page a Bootstrap tooltip when an indicator arrived, so the playlist
  // editor's entries lost their plain ones.  The element here stands for one a
  // page adds after its setup.
  const give = await openWithIndicators(page);
  await page.evaluate(() => {
    const plain = document.createElement('span');
    plain.id = 'fppTestsPlainTitle';
    plain.title = 'fpp-tests plain title';
    document.body.append(plain);
  });
  await give([{ pluginName: 'fpp-tests-hdr-arrives', visible: true, tooltip: 'fpp-tests arrives' }]);
  // Drawn and given its tooltip in one go: once it is there, any sweep has run.
  await expect(page.locator('#header_plugin_indicators .pluginIndicator')).toHaveCount(1, { timeout: 15_000 });
  const plain = page.locator('#fppTestsPlainTitle');
  await expect(plain).toHaveAttribute('title', 'fpp-tests plain title');
  expect(await plain.evaluate((e) => !!(window as any).bootstrap.Tooltip.getInstance(e)), 'made a tooltip').toBe(false);
});

test("an indicator's open tooltip goes away with the indicator", async ({ page }) => {
  // Regression: with the same early commit, when the last indicator went while
  // the mouse was on it, its tooltip stayed on screen.  Before fpp#3475 an
  // indicator that arrives after the page's setup has no such tooltip at all.
  const give = await openWithIndicators(page);
  await give([{ pluginName: 'fpp-tests-hdr-goes', visible: true, tooltip: 'fpp-tests goes away' }]);
  const ind = page.locator('#header_plugin_indicators .pluginIndicator');
  await expect(ind).toHaveCount(1, { timeout: 15_000 });
  await ind.hover();
  // By its text: the rest of the header closes up under the mouse, which may
  // open another tooltip.
  const tip = page.locator('.tooltip', { hasText: 'fpp-tests goes away' });
  await expect(tip).toBeVisible();
  await give([]);
  await expect(ind).toHaveCount(0, { timeout: 15_000 });
  await expect(tip).toHaveCount(0);
});
