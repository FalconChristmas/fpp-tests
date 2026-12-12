import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';

// Source Interface on the E1.31 / ArtNet / DDP tab: fppd binds its broadcast,
// multicast and Art-Net port 6454 sockets to that interface's address, so the
// selector shows whenever an output uses one of them - E1.31 multicast or
// sync, Art-Net broadcast, Art-Net unicast from the ArtNet port, ArtSync -
// and only then. Before fpp 674eb910b it showed only for multicast and
// broadcast, so a player sending Art-Net from port 6454 could be left bound
// to the wrong port with no way to see or change it.

test.skip(!container, 'changes the player\'s output config');

const uni = (type: number, extra: Record<string, unknown> = {}) => ({
  active: 1, description: `fpp-tests ${type}`, id: 1, startChannel: 1, universeCount: 1, channelCount: 510,
  type, address: type === 0 || type === 2 ? '' : '10.0.0.5', priority: 0, monitor: 0, deDuplicate: 0, ...extra,
});

async function put(request: APIRequestContext, universes: object[], extra: Record<string, unknown> = {}) {
  const body = { channelOutputs: [{ type: 'universes', enabled: 1, interface: 'eth0', threaded: 3, pacingRate: 90,
    startChannel: 1, channelCount: -1, universes, ...extra }] };
  const r = await request.post('/api/channel/output/universeOutputs', { data: body });
  expect(r.ok(), await r.text()).toBe(true);
}

let before: string | null = null;
let uiLevel = '0';
test.beforeEach(async ({ request }) => {
  const r = await request.get('/api/channel/output/universeOutputs');
  before = r.ok() ? await r.text() : null;
  uiLevel = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
  expect((await request.put('/api/settings/uiLevel', { data: '1' })).ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post('/api/channel/output/universeOutputs', {
    data: Buffer.from(before && !before.includes('File not found') ? before : '{"channelOutputs": []}'),
  });
  await request.put('/api/settings/uiLevel', { data: uiLevel || '0' });
});

async function open(page: Page, request: APIRequestContext, universes: object[], extra: Record<string, unknown> = {}) {
  await put(request, universes, extra);
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-e131-tab').click();
  await expect(page.locator('#tblUniversesBody > tr')).toHaveCount(universes.length, { timeout: 15_000 });
  await expect(page.locator('#btnSaveUniverses')).toBeEnabled();
  return page.locator('#sourceInterfaceDiv');
}

test('shown for Art-Net sent from the ArtNet port, hidden for plain unicast', async ({ page, request }) => {
  await expect(await open(page, request, [uni(3)])).toBeVisible();
  await expect(await open(page, request, [uni(9)])).toBeHidden();
  await expect(await open(page, request, [uni(1)])).toBeHidden();
  await expect(await open(page, request, [uni(5)])).toBeHidden();
});

test('shown for multicast and broadcast, as before', async ({ page, request }) => {
  await expect(await open(page, request, [uni(0)])).toBeVisible();
  await expect(await open(page, request, [uni(2)])).toBeVisible();
});

test('shown for E1.31 unicast with a sync universe', async ({ page, request }) => {
  await expect(await open(page, request, [uni(1, { syncUniverse: 7 })])).toBeVisible();
});

test('follows ArtSync and the output type as they are changed', async ({ page, request }) => {
  const div = await open(page, request, [uni(9)]);
  await expect(div).toBeHidden();
  await page.locator('#E131ArtNetSync').check();
  await expect(div).toBeVisible();
  await page.locator('#E131ArtNetSync').uncheck();
  await expect(div).toBeHidden();
  await page.locator('#universeType\\[0\\]').selectOption('3');
  await expect(div).toBeVisible();
  await page.locator('#universeType\\[0\\]').selectOption('9');
  await expect(div).toBeHidden();
});

test('an ArtSync saved on is shown with the selector', async ({ page, request }) => {
  await expect(await open(page, request, [uni(9)], { artNetSync: 1 })).toBeVisible();
});
