import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';
import { failApi } from './fail-api';

// Save on the E1.31 / ArtNet / DDP tab of Channel Outputs (postUniverseJSON
// in fpp.js): one output's own pacing rate, and a save the player refuses.

test.skip(!container, "changes the player's output config");

const URL = '/api/channel/output/universeOutputs';
const config = () => ({ channelOutputs: [{ type: 'universes', enabled: 1, interface: 'eth0', threaded: 3, pacingRate: 90,
  startChannel: 1, channelCount: -1, universes: [1, 2].map((i) => ({ active: 1, description: `fpp-tests ${i}`, id: i,
    startChannel: 1 + (i - 1) * 510, universeCount: 1, channelCount: 510, type: 1, address: `192.0.2.${i}`, priority: 0,
    monitor: 0, deDuplicate: 0 })) }] });
const stored = async (request: APIRequestContext) => (await (await request.get(URL)).json()).channelOutputs[0];

let before: string | null = null;
let uiLevel = '0';
test.beforeEach(async ({ request }) => {
  const r = await request.get(URL);
  before = r.ok() ? await r.text() : null;
  uiLevel = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
  await request.put('/api/settings/uiLevel', { data: '1' });
  expect((await request.post(URL, { data: config() })).ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(URL, { data: Buffer.from(before && !before.includes('File not found') ? before : '{"channelOutputs": []}') });
  await request.put('/api/settings/uiLevel', { data: uiLevel || '0' });
});

const row = (page: Page, i: number) => page.locator('#tblUniversesBody > tr').nth(i);
async function open(page: Page) {
  page.on('dialog', (d) => d.accept());
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-e131-tab').click();
  await expect(page.locator('#tblUniversesBody > tr')).toHaveCount(2, { timeout: 15_000 });
}
const clickSave = (page: Page) => page.locator('#frmUniverses input[value="Save"]:not(.Zebra_Pin_Clone *)').click();

test("one output's own pacing rate is saved with it, shown again, and gone once back at Default", async ({ page, request }) => {
  await open(page);
  const save = async () => {
    const posted = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(URL));
    await clickSave(page);
    expect((await posted).ok()).toBe(true);
  };
  await expect(row(page, 1).locator('select.pacingRate')).toHaveValue('-1');
  await row(page, 1).locator('select.pacingRate').selectOption('30');
  await save();
  let now = await stored(request);
  expect(now.universes[1].pacingRate).toBe(30);
  expect(now.universes[0], 'the other output has none').not.toHaveProperty('pacingRate');
  expect(now.pacingRate, 'nor is the rate for all of them changed').toBe(90);

  await open(page);
  await expect(row(page, 1).locator('select.pacingRate')).toHaveValue('30');
  // 0 is "Disabled" for this output, not "none set".
  await row(page, 1).locator('select.pacingRate').selectOption('0');
  await save();
  expect((await stored(request)).universes[1].pacingRate).toBe(0);
  await row(page, 1).locator('select.pacingRate').selectOption('-1');
  await save();
  now = await stored(request);
  expect(now.universes[1]).not.toHaveProperty('pacingRate');
});

test('outputs the player did not save are reported, and stay on the page as typed', async ({ page, request }) => {
  await open(page);
  const first = await stored(request);
  await failApi(page, URL, 500, { methods: ['POST'] });
  await row(page, 0).locator('input.txtDesc').fill('fpp-tests not saved');
  await clickSave(page);
  await expect(page.locator('.modal.show')).toContainText('Unable to save E1.31 Universes.');
  await expect(page.locator('.jGrowl-notification', { hasText: 'E1.31 Universes Saved' })).toHaveCount(0);
  await expect(row(page, 0).locator('input.txtDesc')).toHaveValue('fpp-tests not saved');
  expect(await stored(request)).toEqual(first);
});
