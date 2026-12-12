import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';

// The ArtSync checkbox (Advanced) on the E1.31 / ArtNet / DDP tab: it shows
// and saves the universes output's "artNetSync", which turns on fppd's
// ArtSync broadcast after each frame. Off unless set (fpp 121e5b134: before
// it, every Art-Net output broadcast ArtSync with no way to stop it).

test.skip(!container, 'changes the player\'s output config and UI level');

const ARTNET = {
  active: 1, description: 'fpp-tests artnet', id: 1, startChannel: 1, universeCount: 1, channelCount: 510,
  type: 9, address: '10.0.0.5', priority: 0, monitor: 0, deDuplicate: 0,
};

async function put(request: APIRequestContext, extra: Record<string, unknown>) {
  const body = { channelOutputs: [{ type: 'universes', enabled: 1, interface: 'eth0', threaded: 3, pacingRate: 90,
    startChannel: 1, channelCount: -1, universes: [ARTNET], ...extra }] };
  const r = await request.post('/api/channel/output/universeOutputs', { data: body });
  expect(r.ok(), await r.text()).toBe(true);
}

async function saved(request: APIRequestContext) {
  const r = await request.get('/api/channel/output/universeOutputs');
  return r.ok() ? (await r.json())?.channelOutputs?.[0] : undefined;
}

let before: string | null = null;
let uiLevel = '0';
test.beforeEach(async ({ request }) => {
  const r = await request.get('/api/channel/output/universeOutputs');
  before = r.ok() ? await r.text() : null;
  uiLevel = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
});
test.afterEach(async ({ request }) => {
  await request.post('/api/channel/output/universeOutputs', {
    data: Buffer.from(before && !before.includes('File not found') ? before : '{"channelOutputs": []}'),
  });
  await request.put('/api/settings/uiLevel', { data: uiLevel || '0' });
});

async function open(page: Page, request: APIRequestContext, level: string) {
  expect((await request.put('/api/settings/uiLevel', { data: level })).ok()).toBe(true);
  page.on('dialog', (d) => d.accept());
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-e131-tab').click();
  await expect(page.locator('#tblUniversesBody > tr')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('#btnSaveUniverses')).toBeEnabled();
}

async function save(page: Page, request: APIRequestContext, want: number) {
  await page.locator('#btnSaveUniverses').click();
  await expect.poll(async () => (await saved(request))?.artNetSync, { timeout: 15_000 }).toBe(want);
}

test('ArtSync shows the saved setting and saves what is ticked', async ({ page, request }) => {
  await put(request, { artNetSync: 1 });
  await open(page, request, '1');
  const box = page.locator('#E131ArtNetSync');
  await expect(box).toBeVisible();
  await expect(box).toBeChecked();
  await box.uncheck();
  await save(page, request, 0);
  await box.check();
  await save(page, request, 1);
});

test('ArtSync is off for an output saved without it', async ({ page, request }) => {
  await put(request, {});
  await open(page, request, '1');
  await expect(page.locator('#E131ArtNetSync')).not.toBeChecked();
  await save(page, request, 0);
});

test('below Advanced, ArtSync is hidden and a save keeps what was set', async ({ page, request }) => {
  await put(request, { artNetSync: 1 });
  await open(page, request, '0');
  await expect(page.locator('#E131ArtNetSync')).toBeHidden();
  // a change elsewhere on the tab, then Save
  await page.locator('#txtDesc\\[0\\]').fill('fpp-tests artnet renamed');
  await page.locator('#btnSaveUniverses').click();
  await expect.poll(async () => (await saved(request))?.universes?.[0]?.description, { timeout: 15_000 })
    .toBe('fpp-tests artnet renamed');
  expect((await saved(request))?.artNetSync).toBe(1);
});
