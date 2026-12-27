import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// Using the WLED-styled overlay page (www/wled/index.php): the colours,
// palette and settings chosen are what the effect is started with, and a
// preset puts them back.  The commands are recorded, not run; that they reach
// fppd, and the presets file, is wled-overlay-page.spec.ts's.

const MODELS = [
  { Name: 'Arch', Type: 'Channel', ChannelCount: 150, ChannelCountPerNode: 3, StartChannel: 1, isActive: 0 },
  { Name: 'White Tree', Type: 'Channel', ChannelCount: 400, ChannelCountPerNode: 4, StartChannel: 200, isActive: 0 },
];
const EFFECT = { name: 'Sparkle', args: [
  { name: 'speed', description: 'Speed', type: 'range', min: 0, max: 255, default: '128' },
  { name: 'mirror', description: 'Mirror', type: 'bool', default: '0' },
  { name: 'mode', description: 'Mode', type: 'string', contents: ['Slow', 'Fast'], default: 'Slow' },
  { name: 'label', description: 'Label', type: 'string', default: '' },
  { name: 'color1', description: 'Color', type: 'color', default: '#ff0000' },
  { name: 'color2', description: 'Color 2', type: 'color', default: '#00ff00' },
  { name: 'palette', description: 'Palette', type: 'string', contents: ['Default', 'Rainbow', 'Lava'], default: 'Default' },
] };

type Sent = { command: string; args: string[] };
async function open(page: Page, presets: object[] = []) {
  const sent: Sent[] = [], puts: string[] = [];
  const answer = { fail: false };
  await page.route('**/api/overlays/models', (r) => r.fulfill({ json: MODELS }));
  await page.route('**/api/overlays/running', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/overlays/effects?full=true', (r) => r.fulfill({ json: [EFFECT] }));
  await page.route('**/api/configfile/commandPresets.json', (r) => r.fulfill({ json: { commands: presets } }));
  await page.route('**/api/overlays/model/**', (r) => { puts.push(`${new URL(r.request().url()).pathname} ${r.request().postData()}`); return r.fulfill({ json: { Status: 'OK' } }); });
  await page.route('**/api/command', (r) => {
    if (answer.fail) return r.fulfill({ status: 500, body: '' });
    const { command, args } = r.request().postDataJSON();
    sent.push({ command, args });
    return r.fulfill({ body: 'OK' });
  });
  await page.goto('/wled/');
  await expect(page.locator('#modelSummary')).toContainText('Arch');
  return { sent, puts, answer };
}
const tab = (page: Page, name: string) => page.locator(`.tablink[data-tab="tab-${name}"]`).click();
const status = (page: Page, text: string) => expect(page.locator('#status')).toHaveText(text);

test('the settings, colours and palette chosen are what the effect is started with', async ({ page }) => {
  const { sent } = await open(page);
  // A colour by its hex, and one from the row of swatches, in the next slot.
  await page.locator('#hexc').fill('#102030');
  await page.locator('#hexc').dispatchEvent('change');
  await page.locator('#csl1').click();
  await page.locator('#quickColors .qcs').nth(6).click();
  await expect(page.locator('#hexc')).toHaveValue('0000FF');
  await page.locator('#modelSelectC').selectOption('White Tree');
  await expect(page.locator('#modelSelectE')).toHaveValue('White Tree');

  await tab(page, 'fx');
  await page.locator('#fxSearch').fill('zzz');
  await expect(page.locator('#effectList')).toContainText('No matches');
  await page.locator('#fxSearch').fill('spark');
  await page.locator('#effectList .item', { hasText: 'Sparkle' }).click();
  await page.locator('#effectForm input[data-arg="speed"]').fill('200');
  await page.locator('#ck-mirror').evaluate((el: HTMLInputElement) => el.click());
  await page.locator('#effectForm select[data-arg="mode"]').selectOption('Fast');
  await page.locator('#effectForm input[data-arg="label"]').fill('hi "there"');
  await page.locator('#effectForm input[data-arg="label"]').dispatchEvent('change');
  await page.locator('#paletteList .item[data-pal="Lava"]').evaluate((el: HTMLElement) => el.click());
  await page.locator('#runBtn').click();
  await status(page, 'Started: Sparkle');
  expect(sent).toEqual([{ command: 'Overlay Model Effect', args: ['White Tree', 'Enabled', 'Sparkle', '200', '1', 'Fast', 'hi "there"', '#102030', '#0000FF', 'Lava'] }]);
});

test('white is offered on a model with a white channel, and goes with the colour', async ({ page }) => {
  await open(page);
  await page.locator('#modelSelectC').selectOption('White Tree');
  await expect(page.locator('#wwrap')).toBeVisible();
  await page.locator('#sliderW').fill('64');
  await page.locator('#hexc').fill('#112233');
  await page.locator('#hexc').dispatchEvent('change');
  await expect(page.locator('#hexc'), 'a colour typed without white keeps it').toHaveValue('11223340');
  await page.locator('#hexc').fill('44556680');
  await page.locator('#hexc').dispatchEvent('change');
  await expect(page.locator('#sliderW')).toHaveValue('128');
  // Not a colour: nothing changes.
  await page.locator('#hexc').fill('zzzzzz');
  await page.locator('#hexc').dispatchEvent('change');
  await expect(page.locator('#sliderW')).toHaveValue('128');
});

test('white is not offered on a model without a white channel', async ({ page }) => {
  test.fail(true, 'the page has no style for the class that hides the White slider (FUTURE.md)');
  await open(page);
  await expect(page.locator('#modelSelectC')).toHaveValue('Arch');
  await expect(page.locator('#wwrap'), 'the page means to hide it').toHaveClass(/hide/);
  await expect(page.locator('#wwrap')).toBeHidden();
});

test('a preset puts its model, colours and settings back on the page and runs as it was saved', async ({ page }) => {
  const args = ['White Tree', 'Enabled', 'Sparkle', '33', '1', 'Fast', 'x', '#ABCDEF', '#010203', 'Rainbow'];
  const { sent, answer } = await open(page, [
    { name: 'Mine', command: 'Overlay Model Effect', args }, { name: 'Broken', command: 'Overlay Model Effect', args: ['Arch'] }]);
  await tab(page, 'presets');
  const load = (name: string) => page.locator('.preset-item', { hasText: name }).locator('.btn.primary').click();
  await load('Broken');
  await status(page, 'Preset is malformed');
  expect(sent).toEqual([]);
  await load('Mine');
  await status(page, 'Loaded: Mine');
  expect(sent).toEqual([{ command: 'Overlay Model Effect', args }]);
  await expect(page.locator('#modelSelectC')).toHaveValue('White Tree');
  // What the page would start now is the preset again.
  await tab(page, 'fx');
  await page.locator('#runBtn').click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1].args).toEqual(args);
  answer.fail = true;
  await tab(page, 'presets');
  await load('Mine');
  await status(page, 'Failed to apply preset');
});

test('the power button turns on a model with no effect picked, and starts the one that is', async ({ page }) => {
  const { sent, puts } = await open(page);
  const power = page.locator('#powerBtn');
  await power.click();
  await status(page, 'Enabled');
  expect(puts).toEqual(['/api/overlays/model/Arch/state {"State":1}']);
  await tab(page, 'fx');
  await page.locator('#effectList .item').first().click();
  await power.click();
  await status(page, 'Started: Sparkle');
  expect(sent[0].args.slice(0, 3)).toEqual(['Arch', 'Enabled', 'Sparkle']);
});
