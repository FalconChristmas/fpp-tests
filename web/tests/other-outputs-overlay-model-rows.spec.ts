import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container, inPlayer } from './container';

// Rows of the "Other" channel output tabs (co-other-modules.php) that draw on
// a Pixel Overlay Model or a framebuffer (Virtual Display, Virtual Matrix:
// OtherAutoFBBaseDevice), a PCA9685 saved before its micro-seconds box
// existed, and a Control Channel's preset rows.  Each is saved to
// co-other.json, which fppd reads, so the check is the saved row.  The
// model is the one an enabled Virtual Matrix on fb2 makes ("FB - fb2",
// 40x30), as in virtual-matrix-add-output.spec.ts.

test.skip(!container, "changes the player's output config");

let before: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get('/api/channel/output/co-other');
  before = r.ok() ? await r.text() : null;
});
test.afterEach(async ({ request }) => {
  await request.post('/api/channel/output/co-other', { data: Buffer.from(before ?? '{"channelOutputs": []}') });
});

async function put(request: APIRequestContext, outputs: object[]) {
  const r = await request.post('/api/channel/output/co-other', { data: { channelOutputs: outputs } });
  expect(r.ok(), await r.text()).toBe(true);
}
const saved = async (request: APIRequestContext) =>
  (await (await request.get('/api/channel/output/co-other')).json()).channelOutputs as any[];

const FB2 = { type: 'VirtualMatrix', enabled: 1, startChannel: 1, channelCount: 40 * 30 * 3, width: 40, height: 30,
  layout: '40x30', colorOrder: 'RGB', invert: 0, device: 'fb2', scaling: 'Hardware', modelName: '' };

async function withModel(request: APIRequestContext, outputs: object[]) {
  await put(request, [FB2, ...outputs]);
  await expect.poll(async () => (await (await request.get('/api/overlays/models')).json())
    .filter((m: any) => m.Name === 'FB - fb2').length, { message: 'the FB - fb2 model', timeout: 15_000 }).toBe(1);
}

// The page with a framebuffer device to offer (the container has none).
async function open(page: Page, category: string) {
  page.on('dialog', (d) => d.accept());
  await page.route('**/channeloutputs.php*', async (route) => {
    const r = await route.fetch();
    const html = (await r.text()).replace('var FBDevices = new Array();',
      "var FBDevices = new Array(); FBDevices['HDMI-A-1'] = 'HDMI-A-1';");
    await route.fulfill({ response: r, body: html });
  });
  await page.goto('/channeloutputs.php');
  await expect(page.locator('#addOutputCategoryMenu')).toBeAttached({ timeout: 15_000 });
  await page.locator(`#tab-other-${category}-tab`).click();
}
const rows = (page: Page, category: string) => page.locator(`#tblOther-${category} > tbody > tr`);
async function save(page: Page, category: string) {
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/channel/output/co-other');
  await page.locator(`#tab-other-${category} input[value="Save"]:not(.Zebra_Pin_Clone *)`).click();
  expect((await posted).ok()).toBe(true);
}

test('a Virtual Display saved with the old ModelName and PixelSize keys opens on that model and size, and is saved with the new ones', async ({ page, request }) => {
  // fppd's VirtualDisplay reads ModelName/PixelSize, then modelName/
  // pixelSize over them; the page converts the old keys when it draws the row.
  await withModel(request, [{ type: 'VirtualDisplay', enabled: 0, startChannel: 1, channelCount: 1024, ModelName: 'FB - fb2', PixelSize: 3 }]);
  await open(page, 'VirtualDisplay');
  const row = rows(page, 'VirtualDisplay').filter({ has: page.locator('select.pixelSize') });
  await expect(row).toHaveCount(1);
  await expect(row.locator('select.device')).toHaveValue('FB - fb2');
  await expect(row.locator('select.pixelSize')).toHaveValue('3');
  await expect(row.locator('.fbInfo'), 'no framebuffer settings for a model').toBeHidden();
  await row.locator('select.pixelSize').selectOption('4');
  await save(page, 'VirtualDisplay');
  const vd = (await saved(request)).find((o) => o.type === 'VirtualDisplay');
  expect([vd.modelName, vd.pixelSize]).toEqual(['FB - fb2', 4]);
  expect(vd.device, 'a model, not a framebuffer').toBeUndefined();
});

test('a Virtual Matrix moved from a model to Auto Create gets the framebuffer settings, and its count follows their size', async ({ page, request }) => {
  await withModel(request, [{ ...FB2, enabled: 0, startChannel: 5000, channelCount: 3600, device: '', modelName: 'FB - fb2' }]);
  await open(page, 'VirtualDisplay');
  await expect(rows(page, 'VirtualDisplay')).toHaveCount(2);
  const row = rows(page, 'VirtualDisplay').nth(1);
  await expect(row.locator('select.device')).toHaveValue('FB - fb2');
  await expect(row.locator('.fbInfo')).toBeHidden();
  await row.locator('select.device').selectOption('');
  await expect(row.locator('.fbInfo')).toBeVisible();
  await expect(row.locator('input.width')).toHaveValue('192');
  await expect(row.locator('input.count')).toHaveValue(String(192 * 108 * 3));
  await row.locator('input.width').fill('64');
  await row.locator('input.height').fill('32');
  await row.locator('input.height').press('Tab');
  await expect(row.locator('input.count')).toHaveValue(String(64 * 32 * 3));
  // And back onto the model: its channels again.
  await row.locator('select.device').selectOption('FB - fb2');
  await expect(row.locator('.fbInfo')).toBeHidden();
  await expect(row.locator('input.count')).toHaveValue(String(40 * 30 * 3));
  await row.locator('select.device').selectOption('');
  await row.locator('input.height').dispatchEvent('change');
  await row.locator('select.fbDevice').selectOption('HDMI-A-1');
  await save(page, 'VirtualDisplay');
  const vm = (await saved(request)).find((o) => o.type === 'VirtualMatrix' && o.startChannel === 5000);
  expect([vm.modelName, vm.device, vm.width, vm.height, vm.channelCount]).toEqual(['', 'HDMI-A-1', 64, 32, 64 * 32 * 3]);
});

const i2c = '/dev/i2c-1';
test('a PCA9685 saved before its micro-seconds box opens with it ticked, as fppd takes it, and is saved so', async ({ page, request }) => {
  // PCA9685.cpp treats a missing asUsec as micro-seconds; so must the page,
  // or a Save turns the servos' 1000-2000 us range into register counts.
  inPlayer('touch', i2c);
  try {
    await put(request, [{ type: 'PCA9685', enabled: 0, startChannel: 1, channelCount: 16, device: 'i2c-1', deviceID: 64, frequency: 50,
      ports: [{ dataType: 0, zeroBehavior: 0, min: 1000, max: 2000, center: 1500, description: 'pan' }] }]);
    await open(page, 'PWM');
    const row = rows(page, 'PWM').first();
    await expect(row.locator('input.asUsec')).toBeChecked();
    await save(page, 'PWM');
    const pca = (await saved(request)).find((o) => o.type === 'PCA9685');
    expect(pca.asUsec).toBe(1);
    expect(pca.ports[0]).toMatchObject({ min: 1000, max: 2000, center: 1500, description: 'pan' });
  } finally {
    inPlayer('rm', '-f', i2c);
  }
});

const CONTROL = { type: 'ControlChannel', enabled: 0, startChannel: 40, channelCount: 1,
  values: [{ value: 10, preset: '' }, { value: 20, preset: '' }] };
const presetRows = (page: Page) => page.locator('#tab-other-ControlSignal .presetRow');

test('a Control Channel\'s Add puts a new preset row after the others, saved with the value given it', async ({ page, request }) => {
  await put(request, [CONTROL]);
  await open(page, 'ControlSignal');
  await expect(presetRows(page)).toHaveCount(2);
  await page.locator('#tab-other-ControlSignal #btnAddPreset').click();
  await expect(presetRows(page)).toHaveCount(3);
  await expect(presetRows(page).nth(2).locator('#channelValue')).toHaveValue('1');
  await presetRows(page).nth(2).locator('#channelValue').fill('30');
  await save(page, 'ControlSignal');
  expect((await saved(request)).find((o) => o.type === 'ControlChannel').values.map((v: any) => v.value)).toEqual([10, 20, 30]);
});

test('a Control Channel preset value edited before Add is kept', async ({ page, request }) => {
  // AddPresetValue() appends the new row with container.innerHTML +=, which
  // rebuilds every row from its HTML: a value typed into a row is its
  // property, not its attribute, so it goes back to what was loaded.  The
  // edit is lost from the page and from what Save then writes, with nothing
  // on the screen to say so until the row is looked at again.  (The test
  // above is the control: rows added first and then filled in are saved.)
  test.fail(true, 'AddPresetValue rebuilds the rows with innerHTML += (FUTURE.md)');
  await put(request, [CONTROL]);
  await open(page, 'ControlSignal');
  await presetRows(page).first().locator('#channelValue').fill('15');
  await page.locator('#tab-other-ControlSignal #btnAddPreset').click();
  await expect(presetRows(page)).toHaveCount(3);
  await expect(presetRows(page).first().locator('#channelValue')).toHaveValue('15', { timeout: 2000 });
  await save(page, 'ControlSignal');
  expect((await saved(request)).find((o) => o.type === 'ControlChannel').values.map((v: any) => v.value)).toEqual([15, 20, 1]);
});
