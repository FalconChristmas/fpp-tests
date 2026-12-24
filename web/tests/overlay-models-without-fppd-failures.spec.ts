import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { barrier, failApi, recordWrites } from './fail-api';

// The Pixel Overlay Models page while fppd is not running: it shows the
// models as saved (config/model-overlays.json) and Save writes that file.
// A file that is there but cannot be read must not be saved over; one that
// is not there is a player with no models yet.  All answered by the test.

const FILE = '/api/configfile/model-overlays.json';

async function open(page: Page, file: { status: number; json?: object }, saveStatus = 200) {
  page.on('dialog', (d) => d.accept());
  await failApi(page, '/api/overlays/models', 503);
  await failApi(page, '/api/overlays/settings', 503);
  await page.route((u) => u.pathname === FILE, (route) => route.request().method() === 'GET'
    ? route.fulfill(file.json ? { json: file.json } : { status: file.status, body: 'no' })
    : route.fulfill({ status: saveStatus, json: { Status: saveStatus === 200 ? 'OK' : 'Error' } }));
  const writes = recordWrites(page, FILE);
  await page.goto('/pixeloverlaymodels.php');
  return writes;
}
const save = (page: Page) => page.locator('input[type=button][value="Save"]:visible').first().click();
const close = (page: Page) => page.locator('.modal.show .modal-footer button').first().click();
const model = { Name: 'arch', Type: 'Channel', StartChannel: 1, ChannelCount: 150, ChannelCountPerNode: 3, Orientation: 'horizontal',
  StartCorner: 'TL', StringCount: 1, StrandsPerString: 1, xLights: false };

test('saved models that cannot be read are reported, and Save writes nothing over them', async ({ page }) => {
  const writes = await open(page, { status: 500 });
  await expect(page.locator('.modal.show')).toContainText('fppd is not running, and the saved models could not be read.');
  await close(page);
  await expect(page.locator('.modal.show')).toHaveCount(0);
  await save(page);
  await expect(page.locator('.modal.show')).toContainText('Models were not loaded');
  await barrier(page);
  expect(writes).toEqual([]);
});

test('with no models saved yet, the page opens empty and one can be added and saved', async ({ page }) => {
  const writes = await open(page, { status: 404 });
  await expect(page.locator('#modelsFromFileNote')).toBeVisible();
  await expect(page.locator('#channelMemMaps tbody tr')).toHaveCount(0);
  await page.evaluate(() => (window as any).AddNewChannelModel());
  await page.locator('#channelMemMaps tbody tr input.blk').fill('first');
  await save(page);
  await expect(page.locator('.jGrowl-notification', { hasText: 'fppd loads them when it starts' })).toBeVisible();
  expect(writes).toHaveLength(1);
  const { models, autoCreate } = JSON.parse(writes[0].body);
  expect(models.map((m: any) => m.Name)).toEqual(['first']);
  expect(autoCreate).toBe(true);
});

test('a save of the file that fails says so, not that the models are saved', async ({ page }) => {
  const writes = await open(page, { status: 200, json: { models: [model], autoCreate: false } }, 500);
  await expect(page.locator('#channelMemMaps tbody tr')).toHaveCount(1);
  await save(page);
  await expect(page.locator('.modal.show')).toContainText('Save Failed');
  expect(writes).toHaveLength(1);
  await expect(page.locator('.jGrowl-notification', { hasText: 'Pixel Overlay Models saved' })).toHaveCount(0);
  await expect(page.locator('#channelMemMaps tbody tr input.blk')).toHaveValue('arch');
});
