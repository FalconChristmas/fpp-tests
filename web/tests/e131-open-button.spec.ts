import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';
import { clearProxies } from './proxy-controller';

// The Open button on each row of the E1.31 / ArtNet / DDP tab of Channel
// Outputs (co-universes.php, OpenE131IP() in fpp.js): it opens the row's
// controller's web page in a new tab, through this player's /proxy/ when
// the controller is on the proxy list and directly otherwise. The new tab's
// requests to the controller are answered here, so no controller is needed.

test.skip(!container, 'changes the player\'s output config and proxy list');

const CONTROLLER = '192.0.2.31';

const universe = (i: number, extra: Record<string, unknown> = {}) => ({
  active: 1, description: `fpp-tests ${i}`, id: i, startChannel: 1, universeCount: 1, channelCount: 510,
  type: 1, address: CONTROLLER, priority: 0, monitor: 0, deDuplicate: 0, ...extra,
});

async function put(request: APIRequestContext, universes: object[]) {
  const r = await request.post('/api/channel/output/universeOutputs', { data: {
    channelOutputs: [{ type: 'universes', enabled: 1, interface: 'eth0', threaded: 1,
                       startChannel: 1, channelCount: -1, universes }] } });
  expect(r.ok(), await r.text()).toBe(true);
}

const proxies = async (request: APIRequestContext) =>
  ((await (await request.get('/api/proxies')).json()) as any[]).map((p) => p.host);

let before: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get('/api/channel/output/universeOutputs');
  before = r.ok() ? await r.text() : null;
  clearProxies();
});
test.afterEach(async ({ request }) => {
  clearProxies();
  await request.post('/api/channel/output/universeOutputs', {
    data: Buffer.from(before && !before.includes('File not found') ? before : '{"channelOutputs": []}'),
  });
});

async function openUniverses(page: Page, rows: number) {
  // The controller's page, wherever the new tab asks for it.
  await page.context().route((u) => u.href.includes(CONTROLLER),
    (route) => route.fulfill({ contentType: 'text/html', body: '<title>controller</title>controller' }));
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-e131-tab').click();
  await expect(page.locator('#tblUniversesBody > tr')).toHaveCount(rows, { timeout: 15_000 });
}

const row = (page: Page, i: number) => page.locator('#tblUniversesBody > tr').nth(i);

// Clicks Open on row i; the URL its new tab ends up at.
async function open(page: Page, i: number) {
  const popup = page.waitForEvent('popup');
  await row(page, i).locator('input.openButton').click();
  const tab = await popup;
  await expect.poll(() => tab.url(), { timeout: 10_000 }).toContain(CONTROLLER);
  const url = tab.url();
  await tab.close();
  return url;
}

test('each unicast row has an Open button that opens its controller in a new tab', async ({ page, request }) => {
  // Added in 1e5da2c38: an Open button beside Ping, hidden with it on the
  // multicast and broadcast types, opening http://<address>/. Before it
  // there was no button.
  await put(request, [universe(1), universe(2, { type: 0, address: '' })]);
  await openUniverses(page, 2);
  await expect(row(page, 0).locator('input.openButton')).toBeVisible();
  await expect(row(page, 1).locator('input.pingButton')).toBeHidden();
  await expect(row(page, 1).locator('input.openButton')).toBeHidden();
  expect(await open(page, 0)).toBe(`http://${CONTROLLER}/`);
  // Turned unicast, the multicast row offers it too.
  await row(page, 1).locator('select.universeType').selectOption('1');
  await expect(row(page, 1).locator('input.openButton')).toBeVisible();
});

test('Open goes through the proxy for a controller on the proxy list', async ({ page, request }) => {
  // Regression: 6f90bbc16.  Open always went straight to the controller,
  // which a browser off the show network can't reach even when this player
  // proxies it.
  expect((await request.post(`/api/proxies/${CONTROLLER}`)).ok()).toBe(true);
  await put(request, [universe(1)]);
  await openUniverses(page, 1);
  const url = await open(page, 0);
  expect(new URL(url).pathname).toBe(`/proxy/${CONTROLLER}/`);
  expect(new URL(url).host).toBe(new URL(page.url()).host);
});

test('Open on a controller not on the proxy list opens it directly and leaves the list alone', async ({ page, request }) => {
  // Regression: b1c12b087.  Open added every controller it opened to the
  // proxy list (rewriting Apache's config and reloading it) and opened it
  // through the proxy.
  await put(request, [universe(1)]);
  await openUniverses(page, 1);
  const posts: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/proxies')) posts.push(r.url()); });
  // The tab is pointed at its URL only once the list has been read (and,
  // before the fix, the controller added to it), so by then any POST is out.
  expect(await open(page, 0)).toBe(`http://${CONTROLLER}/`);
  expect(posts).toEqual([]);
  expect(await proxies(request)).toEqual([]);
});
