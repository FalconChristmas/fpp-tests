import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { usesPipewirePage } from './pw-config-files';

// The Opus RTP page's editor (opus-rtp-config.php).  Save is real: the
// receiving end is pipewire-opus-rtp-instances.json.  The apply and fppd's
// status are answered by the test.

test.skip(!container, 'saves the instances inside the run-web.sh container');

const FILE = 'pipewire-opus-rtp-instances.json', GROUPS = 'pipewire-audio-groups.json';
const { write, read } = usesPipewirePage(FILE, GROUPS);
const instances = (): any[] => read(FILE)?.instances ?? [];

const instance = (id: number, name: string, extra: object = {}) => ({
  id, name, enabled: true, mode: 'send', destIP: `192.0.2.${id}`, port: 5005, channels: 2, interface: '',
  bitrate: 128000, latency: 100, fec: true, dtx: false, packetLoss: 5, ...extra,
});

async function openPage(page: Page, count: number, applyStatus = 200) {
  const applies: string[] = [];
  await page.route('**/api/pipewire/opusrtp/status', (r) => r.fulfill({ json: { active: false, pipelines: [] } }));
  await page.route('**/api/pipewire/opusrtp/apply', (r) => {
    applies.push(r.request().method());
    return r.fulfill(applyStatus === 200
      ? { json: { status: 'OK' } }
      : { status: applyStatus, json: { status: 'ERROR', message: 'fpp-tests apply refusal' } });
  });
  const loaded = page.waitForResponse((r) => r.url().endsWith('/api/pipewire/opusrtp/instances'));
  await page.goto('/opus-rtp-config.php');
  await loaded;
  await expect(cards(page)).toHaveCount(count);
  return applies;
}

const cards = (page: Page) => page.locator('.instance-card');
const field = (page: Page, n: number, name: string) => cards(page).nth(n).locator(`[onchange*="'${name}'"]`);
const saveAndApply = (page: Page) => page.locator('#bottomToolbar button[onclick="SaveAndApply()"]');
const dialog = (page: Page) => page.locator('#dialogOKPopup');
async function type(page: Page, n: number, name: string, value: string) {
  await field(page, n, name).fill(value);
  await field(page, n, name).press('Tab');
}

test('an Opus RTP stream added on its page is saved as edited, beside the ones already there', async ({ page }) => {
  const porch = instance(4, 'Porch');
  write(FILE, { instances: [porch] });
  const applies = await openPage(page, 1);
  await page.locator('button[onclick="AddInstance()"]').first().click();
  await expect(cards(page)).toHaveCount(2);
  await type(page, 1, 'name', 'Yard');
  await field(page, 1, 'mode').selectOption('both');
  await type(page, 1, 'destIP', '192.0.2.10');
  await type(page, 1, 'port', '5012');
  await field(page, 1, 'channels').selectOption('1');
  await field(page, 1, 'bitrate').selectOption('64000');
  await type(page, 1, 'latency', '250');
  await field(page, 1, 'fec').uncheck();
  await field(page, 1, 'dtx').check();
  await type(page, 1, 'packetLoss', '12');
  await cards(page).nth(1).locator('input[onchange^="ToggleInstanceEnabled"]').uncheck();

  await saveAndApply(page).click();
  await expect(dialog(page)).toContainText('applied successfully');
  expect(applies).toEqual(['POST']);
  expect(instances()).toEqual([porch, instance(5, 'Yard', {
    enabled: false, mode: 'both', destIP: '192.0.2.10', port: 5012, channels: 1, bitrate: 64000, latency: 250,
    fec: false, dtx: true, packetLoss: 12,
  })]);

  await openPage(page, 2);
  await expect(field(page, 1, 'destIP')).toHaveValue('192.0.2.10');
  await expect(field(page, 1, 'bitrate')).toHaveValue('64000');
  await expect(field(page, 1, 'fec')).not.toBeChecked();
  await expect(field(page, 1, 'packetLoss')).toHaveValue('12');
});

test('deleting an Opus RTP stream takes the one picked, and the last one can go too', async ({ page }) => {
  write(FILE, { instances: [instance(1, 'One'), instance(2, 'Two'), instance(3, 'Three')] });
  await openPage(page, 3);
  const del = (n: number) => cards(page).nth(n).locator('button[onclick^="DeleteInstance"]');
  page.once('dialog', (d) => d.dismiss());
  await del(1).click();
  await expect(cards(page)).toHaveCount(3);
  page.once('dialog', (d) => d.accept());
  await del(1).click();
  await expect(cards(page)).toHaveCount(2);
  await saveAndApply(page).click();
  await expect(dialog(page)).toContainText('applied successfully');
  expect(instances().map((i) => [i.id, i.name])).toEqual([[1, 'One'], [3, 'Three']]);

  await openPage(page, 2);
  for (const left of [1, 0]) {
    page.once('dialog', (d) => d.accept());
    await del(0).click();
    await expect(cards(page)).toHaveCount(left);
  }
  await expect(page.locator('#unsavedChangesBanner')).toBeVisible();
  await saveAndApply(page).click();
  await expect(dialog(page)).toContainText('applied successfully');
  expect(instances()).toEqual([]);
});

test('an Opus RTP save or apply that fails says so', async ({ page }) => {
  write(FILE, { instances: [instance(1, 'Porch')] });
  const applies = await openPage(page, 1, 500);
  await saveAndApply(page).click();
  await expect(dialog(page)).toContainText('Apply Failed');
  await expect(dialog(page)).toContainText('fpp-tests apply refusal');
  expect(applies).toHaveLength(1);

  const again = await openPage(page, 1);
  await page.route('**/api/pipewire/opusrtp/instances', (r) => r.request().method() === 'POST'
    ? r.fulfill({ status: 500, json: { status: 'ERROR', message: 'fpp-tests save refusal' } })
    : r.continue());
  await page.locator('button[onclick="AddInstance()"]').first().click();
  await saveAndApply(page).click();
  await expect(dialog(page)).toContainText('Save Failed');
  await expect(dialog(page)).toContainText('fpp-tests save refusal');
  await expect(page.locator('#unsavedChangesBanner')).toBeVisible();
  expect(again).toEqual([]);
});

test('an Opus RTP sender that no enabled output group feeds is marked idle', async ({ page }) => {
  // Silent for a reason only this page can name: nothing is routed to it.
  write(FILE, { instances: [instance(1, 'Fed'), instance(2, 'Unfed'), instance(3, 'Off Group'), instance(4, 'Rx', { mode: 'receive' })] });
  write(GROUPS, { groups: [
    { id: 1, name: 'Net', enabled: true, channels: 2, members: [{ cardId: 'opusrtp_1' }] },
    { id: 2, name: 'Off', enabled: false, channels: 2, members: [{ cardId: 'opusrtp_3' }] },
  ] });
  await openPage(page, 4);
  await expect(cards(page).nth(1)).toContainText('nothing is routed to this stream yet');
  const idle = await cards(page).evaluateAll((els) => els.map((e) => e.textContent!.includes('nothing is routed to this stream yet')));
  expect(idle).toEqual([false, true, true, false]);
});
