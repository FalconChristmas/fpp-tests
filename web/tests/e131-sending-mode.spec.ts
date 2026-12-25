import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';

// The Sending choice of the E1.31 / ArtNet / DDP outputs
// (UpdateSendingModeOptions() in fpp.js).  With a Max Rate set, fppd always
// sends without blocking, so only single- or multi-threaded is offered; the
// one saved before must carry over as the one like it, or a Save moves the
// output to a mode the user did not pick.
//   threaded: 0 single blocking, 1 multi blocking, 2 single, 3 multi

test.skip(!container, "changes the player's output config");

const OUTPUTS = '/api/channel/output/universeOutputs';
const config = (threaded: number, pacingRate: number) => ({ channelOutputs: [{
  type: 'universes', enabled: 1, interface: 'eth0', threaded, pacingRate, startChannel: 1, channelCount: -1,
  universes: [{ active: 1, description: 'fpp-tests 1', id: 1, startChannel: 1, universeCount: 1, channelCount: 510,
    type: 1, address: '192.0.2.5', priority: 0, monitor: 0, deDuplicate: 0 }] }] });

let before: string | null = null;
let uiLevel = '0';
test.beforeEach(async ({ request }) => {
  const r = await request.get(OUTPUTS);
  before = r.ok() ? await r.text() : null;
  uiLevel = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
  // Sending is offered from the Advanced level up.
  await request.put('/api/settings/uiLevel', { data: '1' });
});
test.afterEach(async ({ request }) => {
  await request.post(OUTPUTS, { data: Buffer.from(before && !before.includes('File not found') ? before : '{"channelOutputs": []}') });
  await request.put('/api/settings/uiLevel', { data: uiLevel || '0' });
});

async function open(page: Page, request: APIRequestContext, threaded: number, pacingRate: number) {
  const r = await request.post(OUTPUTS, { data: config(threaded, pacingRate) });
  expect(r.ok(), await r.text()).toBe(true);
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-e131-tab').click();
  await expect(page.locator('#tblUniversesBody > tr')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('#E131PacingRate')).toHaveValue(String(pacingRate));
  return page.locator('#E131ThreadedOutput');
}
async function save(page: Page, request: APIRequestContext) {
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === OUTPUTS);
  await page.locator('#frmUniverses input[value="Save"]:not(.Zebra_Pin_Clone *)').click();
  expect((await posted).ok()).toBe(true);
  const { threaded, pacingRate } = (await (await request.get(OUTPUTS)).json()).channelOutputs[0];
  return { threaded, pacingRate };
}

test.beforeEach(({ page }) => { page.on('dialog', (d) => d.accept()); });

test('a blocking mode saved with a rate set is shown, and saved, as the mode like it', async ({ page, request }) => {
  for (const [was, label, now] of [[0, 'Single-Threaded', 2], [1, 'Multi-Threaded', 3], [2, 'Single-Threaded', 2]] as const) {
    const sending = await open(page, request, was, 90);
    await expect(sending.locator('option')).toHaveText(['Single-Threaded', 'Multi-Threaded']);
    await expect(sending.locator('option:checked'), `saved as ${was}`).toHaveText(label);
    expect(await save(page, request)).toEqual({ threaded: now, pacingRate: 90 });
  }
});

test('with the rate disabled every mode is offered, and the saved one kept', async ({ page, request }) => {
  const sending = await open(page, request, 0, 0);
  await expect(sending.locator('option')).toHaveText(['Single-Threaded Blocking', 'Multi-Threaded Blocking',
    'Single-Threaded Non-Blocking', 'Multi-Threaded Non-Blocking']);
  await expect(sending).toHaveValue('0');
  // A rate chosen: the choice stays single-threaded, also when it is disabled again.
  await page.locator('#E131PacingRate').selectOption('90');
  await expect(sending.locator('option:checked')).toHaveText('Single-Threaded');
  await page.locator('#E131PacingRate').selectOption('0');
  await expect(sending.locator('option')).toHaveCount(4);
  await expect(sending.locator('option:checked')).toHaveText('Single-Threaded Non-Blocking');
  expect(await save(page, request)).toEqual({ threaded: 2, pacingRate: 0 });
});
