import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { growl } from './plugin-page-flow';
import { CATEGORIES_URL, LIST_URL, infoURL, routePluginsPage } from './plugins-page';

// Browsing the Plugin Manager: the category pills and the Popular strip that
// follows them, a search with matches on another tab, a private plugin
// loaded by its URL, the open detail window, and what the page says when
// something it needs cannot be read.  (plugin-manager-list and
// plugin-manager-views have the lists themselves.)  The list and the
// installed plugins are the test's answers; nothing is installed.

const CORS = { 'Access-Control-Allow-Origin': '*' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const plugin = (name: string, major: string, extra: Record<string, unknown> = {}) => ({
  name, repoName: name, author: 'fpp-tests', description: 'fpp-tests plugin', homeURL: '',
  srcURL: `https://github.com/fpp-tests/${name}.git`,
  versions: [{ minFPPVersion: `${major}.0`, maxFPPVersion: '0', branch: 'master', sha: '' }], ...extra,
});
async function majorOf(request: APIRequestContext): Promise<string> {
  return (await (await request.get('/api/system/info')).json()).Version.split('.')[0];
}

let uiLevel = '0';
test.beforeEach(async ({ request }) => {
  uiLevel = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
});
test.afterEach(async ({ request }) => {
  await request.put('/api/settings/uiLevel', { data: uiLevel || '0' });
});
const setUiLevel = (request: APIRequestContext, level: string) => request.put('/api/settings/uiLevel', { data: level });

// Installed plugins, as GET /api/plugin and /api/plugin/<name> give them.
async function routeInstalled(page: Page, installed: Record<string, unknown>[]) {
  await page.route((u) => u.pathname === '/api/plugin', (r) =>
    (r.request().method() === 'GET' ? r.fulfill({ json: installed.map((p) => p.repoName) }) : r.abort()));
  for (const p of installed) {
    await page.route((u) => u.pathname === `/api/plugin/${p.repoName}`, (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { Status: 'OK', ...p } }) : r.abort()));
  }
}
async function open(page: Page, names: string[]) {
  await page.goto('/plugins.php');
  await page.waitForFunction((n) => n.every((r: string) => ((window as any).pluginInfos || []).some((d: any) => d && d.repoName === r)), names);
}
const card = (page: Page, name: string) => page.locator(`[id="row-${name}"]`);
const tab = (page: Page, name: string) => page.locator(`#pluginTopTabs .nav-link[data-top-tab="${name}"]`);
const detail = (page: Page) => page.locator('#pluginDetailDialog');

test('a category shows its own plugins and its own popular ones, and the Popular strip scrolls by its arrows', async ({ page, request, baseURL }) => {
  const m = await majorOf(request);
  const lights = Array.from({ length: 10 }, (_, i) => plugin(`fpp-tests-light${i}`, m, i === 9 ? { iconURL: 'https://raw.githubusercontent.com/fpp-tests/x/master/icon.png' } : {}));
  const sound = plugin('fpp-tests-sound', m, { iconURL: 'https://raw.githubusercontent.com/fpp-tests/y/master/icon.png' });
  const all = [...lights, sound];
  await page.setViewportSize({ width: 900, height: 900 });
  await routePluginsPage(page, baseURL!, all, Object.fromEntries(all.map((p, i) => [p.repoName, i + 1])));
  await page.route(CATEGORIES_URL, (r) => r.fulfill({ headers: CORS, json: { categories: [{ name: 'Lighting', slug: 'lighting' }, { name: 'Audio', slug: 'audio' }] } }));
  await page.route(LIST_URL, (r) => r.fulfill({ headers: CORS, json: { pluginList: all.map((p) => [p.repoName, infoURL(p.repoName), p === sound ? 'Audio' : 'Lighting']) } }));
  // One picture is there, the other is not.
  await page.route(/\/api\/plugin\/fpp-tests-light9\/icon/, (r) => r.fulfill({ contentType: 'image/png', body: PNG }));
  await open(page, all.map((p) => p.repoName));

  const strip = page.locator('#popularStrip');
  const cards = strip.locator('.pluginPopularCard');
  // The ten most installed: not light0.
  await expect(cards).toHaveCount(10);
  await expect(cards.nth(0)).toContainText('fpp-tests-sound');
  await expect(strip).not.toContainText('fpp-tests-light0');
  await expect(cards.nth(1).locator('img.pluginIcon')).toBeVisible();
  await expect(cards.nth(0).locator('img.pluginIcon'), 'a broken picture').toBeHidden();
  await expect(cards.nth(0).locator('.pluginIconFallback')).toBeVisible();

  await expect(page.locator('#popularStripPrev')).toBeDisabled();
  await page.locator('#popularStripNext').click();
  await expect(page.locator('#popularStripPrev')).toBeEnabled();
  const scrolled = () => strip.evaluate((e) => e.scrollLeft);
  await expect.poll(scrolled).toBeGreaterThan(100);
  await expect(strip).toHaveClass(/is-scrollable-start/);
  await page.locator('#popularStripPrev').click();
  await expect(page.locator('#popularStripPrev')).toBeDisabled();
  await expect.poll(scrolled).toBeLessThanOrEqual(1);

  await page.locator('#pluginCategoryPills [data-category-slug="audio"]').click();
  await expect(page.locator('#popularStripHeading')).toHaveText('Popular in Audio');
  await expect(cards).toHaveCount(1);
  await expect(card(page, 'fpp-tests-sound')).toBeVisible();
  await expect(card(page, 'fpp-tests-light1')).toBeHidden();
  await expect(page.locator('#pluginCategoryPills .nav-link.active')).toHaveCount(1);
  await page.locator('#pluginCategoryPills [data-category-slug="all"]').click();
  await expect(page.locator('#popularStripHeading')).toHaveText('Popular Plugins');
  await expect(card(page, 'fpp-tests-light1')).toBeVisible();
});

test('a search with nothing on this tab says what it found on the other', async ({ page, request, baseURL }) => {
  const m = await majorOf(request);
  await routePluginsPage(page, baseURL!, [plugin('fpp-tests-offered', m)]);
  await routeInstalled(page, [plugin('fpp-tests-inplace', m)]);
  await open(page, ['fpp-tests-offered', 'fpp-tests-inplace']);
  await tab(page, 'available').click();
  await page.locator('#pluginInput').fill('inplace');
  await expect(page.locator('#noAvailCrossRef')).toHaveText(/Found 1 plugin that match on the Installed list\./);
  await expect(page.locator('#noAvailCrossRef')).toBeVisible();
  await tab(page, 'installed').click();
  await expect(card(page, 'fpp-tests-inplace')).toBeVisible();
  await page.locator('#pluginInput').fill('offered');
  await expect(page.locator('#noInstalledCrossRef')).toHaveText(/Found 1 plugin that match on the Available list\./);
  await expect(page.locator('#noInstalledCrossRef')).toBeVisible();
});

test('a plugin loaded by URL with the GitHub credentials is marked Private and is all the page lists', async ({ page, request, baseURL }) => {
  const m = await majorOf(request);
  const url = 'https://raw.githubusercontent.com/fpp-tests/fpp-tests-secret/master/pluginInfo.json';
  await routePluginsPage(page, baseURL!, [plugin('fpp-tests-offered', m),
    plugin('fpp-tests-tooold', m, { versions: [{ minFPPVersion: '1.0', maxFPPVersion: '2.0', branch: 'master', sha: '' }] })]);
  await routeInstalled(page, [plugin('fpp-tests-inplace', m)]);
  await page.route(url, (r) => r.fulfill({ status: 404, headers: CORS, body: '404: Not Found' }));
  const asked: unknown[] = [];
  await page.route('**/api/plugin/fetchInfo', (r) => {
    asked.push(r.request().postDataJSON());
    return r.fulfill({ json: plugin('fpp-tests-secret', m) });
  });
  await setUiLevel(request, '3');
  await open(page, ['fpp-tests-offered', 'fpp-tests-inplace', 'fpp-tests-tooold']);
  await expect(card(page, 'fpp-tests-tooold')).toBeAttached();
  await page.locator('#pluginInput').fill(url);
  await expect(card(page, 'fpp-tests-secret')).toBeVisible({ timeout: 15_000 });
  expect(asked).toEqual([{ url, useCredentials: 1 }]);
  await expect(card(page, 'fpp-tests-secret')).toContainText('Private');
  for (const other of ['fpp-tests-offered', 'fpp-tests-tooold']) await expect(card(page, other)).toBeHidden();
  await tab(page, 'installed').click();
  await expect(card(page, 'fpp-tests-inplace')).toBeHidden();
});

test("an installed plugin's window opens its page, and backing out of Uninstall leaves it", async ({ page, request, baseURL }) => {
  const m = await majorOf(request);
  await routePluginsPage(page, baseURL!, []);
  await routeInstalled(page, [plugin('fpp-tests-inplace', m, { hasIcon: true, pageUrl: 'plugin.php?plugin=fpp-tests-inplace&page=x.php' }),
    plugin('fpp-tests-nopage', m, { hasIcon: false, pageUrl: 'javascript:alert(1)' })]);
  await page.route(/\/api\/plugin\/fpp-tests-inplace\/icon/, (r) => r.fulfill({ contentType: 'image/png', body: PNG }));
  const deletes: string[] = [];
  page.on('request', (r) => { if (r.method() === 'DELETE') deletes.push(r.url()); });
  await open(page, ['fpp-tests-inplace', 'fpp-tests-nopage']);
  const show = (n: string) => page.evaluate((x) => (window as any).ShowPluginDetail(x), n);

  await show('fpp-tests-nopage');
  await expect(detail(page).getByRole('button', { name: 'Uninstall' })).toBeVisible();
  await expect(detail(page).getByRole('button', { name: 'Open' }), 'a script address is offered to open').toHaveCount(0);
  await expect(detail(page).locator('.modal-title .pluginIconFallback')).toBeVisible();
  await detail(page).getByRole('button', { name: 'Uninstall' }).click();
  const popup = page.locator('#uninstallPluginDialog');
  await expect(popup).toContainText('uninstall the fpp-tests-nopage plugin');
  await popup.getByRole('button', { name: 'Abort' }).click();
  await expect(popup).toBeHidden();
  expect(deletes).toEqual([]);

  await show('fpp-tests-inplace');
  await expect(detail(page).locator('.modal-title img.pluginIcon')).toBeVisible();
  const [opened] = await Promise.all([
    page.context().waitForEvent('page'),
    detail(page).getByRole('button', { name: 'Open' }).click(),
  ]);
  expect(opened.url()).toContain('plugin.php?plugin=fpp-tests-inplace&page=x.php');
  await opened.close();
  await expect(detail(page)).toBeHidden();
});

test('the issue and pull request counts reach a window opened before them, and a failed fetch is not repeated', async ({ page, request, baseURL }) => {
  const m = await majorOf(request);
  await setUiLevel(request, '3');
  await routePluginsPage(page, baseURL!, [plugin('fpp-tests-counted', m)]);
  let answer: () => void = () => {};
  const held = new Promise<void>((ok) => { answer = ok; });
  await page.route('**/api/plugin/githubStats*', async (r) => {
    await held;
    await r.fulfill({ json: { repos: { 'fpp-tests/fpp-tests-counted': { openIssues: 3, openPRs: 1 } } } });
  });
  await open(page, ['fpp-tests-counted']);
  await page.evaluate(() => (window as any).ShowPluginDetail('fpp-tests-counted'));
  await expect(detail(page)).toBeVisible();
  const badge = detail(page).locator('.modal-footer .pluginGitHubStats');
  await expect(badge).toHaveCount(0);
  answer();
  await expect(badge).toHaveAttribute('title', '3 open issues, 1 open pull request');
  await expect(card(page, 'fpp-tests-counted').locator('.pluginGitHubStats')).toHaveCount(1);

  let asks = 0;
  await page.unroute('**/api/plugin/githubStats*');
  await page.route('**/api/plugin/githubStats*', (r) => { asks++; return r.fulfill({ status: 500, body: '' }); });
  await page.clock.install();
  await open(page, ['fpp-tests-counted']);
  await expect.poll(() => asks).toBe(1);
  await page.clock.runFor(10_000); // well past the page's wait before it asks again
  expect(asks).toBe(1);
  await expect(card(page, 'fpp-tests-counted')).toBeVisible();
  await expect(page.locator('.pluginGitHubStats')).toHaveCount(0);
});

test('what cannot be read is said, and costs only itself', async ({ page, request, baseURL }) => {
  const m = await majorOf(request);
  const said: string[] = [];
  page.on('dialog', (d) => { said.push(d.message()); void d.accept(); });
  const fail = (r: any) => r.fulfill({ status: 500, body: '' });
  const good = plugin('fpp-tests-offered', m);
  const bad = plugin('fpp-tests-badinfo', m);
  await routePluginsPage(page, baseURL!, [good, bad]);
  await page.route(infoURL('fpp-tests-badinfo'), (r) => r.fulfill({ headers: CORS, body: '{"repoName": ' }));

  // The installed plugins: the list still shows, without the one whose
  // pluginInfo.json is broken, which is its author's to fix.
  await page.route((u) => u.pathname === '/api/plugin', fail);
  await open(page, ['fpp-tests-offered']);
  await expect(card(page, 'fpp-tests-offered')).toBeVisible();
  await expect(card(page, 'fpp-tests-badinfo')).toHaveCount(0);
  await expect.poll(() => said).toEqual(['Error, failed to get list of installed plugins.']);

  // One installed plugin, and an update check of the other.
  await page.unroute((u) => u.pathname === '/api/plugin').catch(() => {});
  await routeInstalled(page, [plugin('fpp-tests-inplace', m), plugin('fpp-tests-broken', m)]);
  await page.route((u) => u.pathname === '/api/plugin/fpp-tests-broken', fail);
  await page.route('**/api/plugin/fpp-tests-inplace/updates', fail);
  said.length = 0;
  await open(page, ['fpp-tests-offered', 'fpp-tests-inplace']);
  await expect.poll(() => said).toEqual(['Error, failed to fetch fpp-tests-broken']);
  said.length = 0;
  await page.evaluate(() => (window as any).CheckPluginForUpdates('fpp-tests-inplace'));
  await expect.poll(() => said).toEqual(['Error, API call failed when checking plugin for updates']);

  // The plugin list itself.
  await page.route(LIST_URL, (r) => r.fulfill({ status: 404, headers: CORS, body: '' }));
  said.length = 0;
  await open(page, ['fpp-tests-inplace']);
  await expect.poll(() => said).toContain('Error, failed to get pluginList.json');
});

test('Reinstall of a plugin whose details could not be read changes nothing and says so', async ({ page, request, baseURL }) => {
  const m = await majorOf(request);
  await routePluginsPage(page, baseURL!, []);
  await routeInstalled(page, [plugin('fpp-tests-inplace', m)]);
  const writes: string[] = [];
  await page.route((u) => u.pathname === '/api/plugin/fpp-tests-inplace/updates', (r) => { writes.push('check'); return r.fulfill({ status: 500, body: '' }); });
  page.on('request', (r) => { if (r.method() === 'DELETE') writes.push(r.url()); });
  await open(page, ['fpp-tests-inplace']);
  // As when it was installed after the page was opened, in another tab.
  await page.evaluate(() => { (window as any).pluginInfos.length = 0; });
  await page.evaluate(() => (window as any).ShowReinstallPluginPopup('fpp-tests-inplace'));
  const popup = page.locator('.modal.show');
  await expect(popup).toContainText('fpp-tests-inplace');
  await popup.locator('.modal-footer button', { hasText: 'Reinstall' }).click();
  await expect(growl(page, 'Cannot reinstall fpp-tests-inplace: its plugin info is not available. Nothing was changed.')).toBeVisible();
  expect(writes).toEqual([]);
});

test('release notes with nothing in them say so', async ({ page, request, baseURL }) => {
  const m = await majorOf(request);
  await routePluginsPage(page, baseURL!, []);
  await routeInstalled(page, [plugin('fpp-tests-inplace', m, { releaseNotesStyle: 'gitHistory' })]);
  let notes: unknown = null;
  await page.route('**/api/plugin/fpp-tests-inplace/releaseNotes', (r) => r.fulfill({ json: notes }));
  await open(page, ['fpp-tests-inplace']);
  const show = () => page.evaluate(() => (window as any).ShowPluginReleaseNotes('fpp-tests-inplace'));
  const body = page.locator('#pluginReleaseNotesModal .modal-body');
  await show();
  await expect(body).toHaveText('No release notes are available for this plugin right now.');
  notes = { style: 'gitHistory', branch: 'master', pending: [], installed: [] };
  await show();
  await expect(body).toHaveText('No commit history is available for this plugin.');
});
