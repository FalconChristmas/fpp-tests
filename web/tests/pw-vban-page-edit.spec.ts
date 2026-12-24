import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { usesPipewirePage } from './pw-config-files';

// The VBAN Audio Streaming page's editor (vban-config.php).  Save is real:
// the receiving end is pipewire-vban-instances.json.  The apply, which
// restarts PipeWire and fppd, is answered by the test; its server side is in
// pw-vban.spec.ts.

test.skip(!container, 'saves the streams inside the run-web.sh container');

const FILE = 'pipewire-vban-instances.json';
const { write, read } = usesPipewirePage(FILE);
const streams = (): any[] => read(FILE)?.instances ?? [];

const stream = (id: number, name: string, extra: object = {}) => ({
  id, name, enabled: true, mode: 'receive', streamName: `S${id}`, sourceIP: '0.0.0.0', destIP: '', port: 6980,
  channels: 2, sampleRate: 48000, format: 'S16LE', interface: '', latency: 100, ttl: 1, dscp: 34, ...extra,
});

// Opens the page; returns the applies it asks for.
async function openPage(page: Page, count: number, applyStatus = 200) {
  const applies: string[] = [];
  await page.route('**/api/pipewire/vban/apply', (r) => {
    applies.push(r.request().method());
    return r.fulfill(applyStatus === 200
      ? { json: { status: 'OK', message: 'fpp-tests applied' } }
      : { status: applyStatus, json: { status: 'ERROR', message: 'fpp-tests apply refusal' } });
  });
  const loaded = page.waitForResponse((r) => r.url().endsWith('/api/pipewire/vban/instances'));
  await page.goto('/vban-config.php');
  await loaded;
  await expect(cards(page)).toHaveCount(count);
  return applies;
}

const cards = (page: Page) => page.locator('#instancesContainer > .card');
const field = (page: Page, n: number, name: string) => cards(page).nth(n).locator(`[onchange*="'${name}'"]`);
const saveAndApply = (page: Page) => page.locator('#bottomToolbar button', { hasText: 'Save & Apply' });
const dialog = (page: Page) => page.locator('#dialogOKPopup');
async function type(page: Page, n: number, name: string, value: string) {
  await field(page, n, name).fill(value);
  await field(page, n, name).press('Tab');
}

test('a stream added on the VBAN page is saved as edited, beside the ones already there', async ({ page }) => {
  const desk = stream(4, 'Desk');
  write(FILE, { instances: [desk] });
  const applies = await openPage(page, 1);
  await page.locator('button[onclick="AddInstance()"]').first().click();
  await expect(cards(page)).toHaveCount(2);
  await type(page, 1, 'name', 'Yard PC');
  await field(page, 1, 'mode').selectOption('both');
  await type(page, 1, 'streamName', 'Show');
  await type(page, 1, 'sourceIP', '192.0.2.4');
  await type(page, 1, 'destIP', '192.0.2.10');
  await type(page, 1, 'port', '6990');
  await field(page, 1, 'channels').selectOption('6');
  await field(page, 1, 'sampleRate').selectOption('44100');
  await field(page, 1, 'format').selectOption('S24LE');
  await type(page, 1, 'latency', '60');
  // The node names the other pages list it under.
  await expect(cards(page).nth(1)).toContainText('vban_yard_pc_recv');
  await expect(cards(page).nth(1)).toContainText('vban_yard_pc_send');

  await saveAndApply(page).click();
  await expect(dialog(page)).toContainText('fpp-tests applied');
  expect(applies).toEqual(['POST']);
  expect(streams()).toEqual([desk, stream(5, 'Yard PC', {
    mode: 'both', streamName: 'Show', sourceIP: '192.0.2.4', destIP: '192.0.2.10', port: 6990,
    channels: 6, sampleRate: 44100, format: 'S24LE', latency: 60,
  })]);

  await openPage(page, 2);
  await expect(field(page, 1, 'name')).toHaveValue('Yard PC');
  await expect(field(page, 1, 'mode')).toHaveValue('both');
  await expect(field(page, 1, 'destIP')).toHaveValue('192.0.2.10');
  await expect(field(page, 1, 'format')).toHaveValue('S24LE');
  await expect(field(page, 0, 'name')).toHaveValue('Desk');
});

test('deleting a VBAN stream asks first, and takes the one picked', async ({ page }) => {
  write(FILE, { instances: [stream(1, 'One'), stream(2, 'Two'), stream(3, 'Three')] });
  await openPage(page, 3);
  const del = cards(page).nth(1).locator('button[onclick^="DeleteInstance"]');
  let asked = '';
  page.once('dialog', (d) => { asked = d.message(); return d.dismiss(); });
  await del.click();
  expect(asked).toContain('"Two"');
  await expect(cards(page)).toHaveCount(3);
  page.once('dialog', (d) => d.accept());
  await del.click();
  await expect(cards(page)).toHaveCount(2);
  await expect(page.locator('#instancesContainer')).toContainText('not saved yet');
  expect(streams()).toHaveLength(3);
  await saveAndApply(page).click();
  await expect(dialog(page)).toContainText('fpp-tests applied');
  expect(streams().map((s) => [s.id, s.name])).toEqual([[1, 'One'], [3, 'Three']]);
});

test('deleting the last VBAN stream can be saved', async ({ page }) => {
  write(FILE, { instances: [stream(1, 'Only')] });
  await openPage(page, 1);
  await expect(saveAndApply(page)).toBeVisible();
  page.once('dialog', (d) => d.accept());
  await cards(page).locator('button[onclick^="DeleteInstance"]').click();
  await expect(cards(page)).toHaveCount(0);
  await expect(page.locator('#instancesContainer')).toContainText('not saved yet');
  test.fail(true, 'the Save & Apply bar is hidden with the last stream, so it comes back on reload (FUTURE.md)');
  await expect(saveAndApply(page)).toBeVisible({ timeout: 3_000 });
  await saveAndApply(page).click();
  await expect(dialog(page)).toContainText('fpp-tests applied');
  expect(streams()).toEqual([]);
});

test.describe('refusals', () => {
  // The player's own refusal of two senders to one address.
  test.use({ allowFailedRequests: [/^POST \/api\/pipewire\/vban\/instances 400$/] });

  test('a VBAN save the player refuses says why, applies nothing and stays unsaved', async ({ page }) => {
    const out = stream(1, 'Out', { mode: 'send', destIP: '192.0.2.10' });
    write(FILE, { instances: [out] });
    const applies = await openPage(page, 1);
    await page.locator('button[onclick="AddInstance()"]').first().click();
    await field(page, 1, 'mode').selectOption('send');
    await type(page, 1, 'destIP', '192.0.2.10');
    await saveAndApply(page).click();
    await expect(dialog(page)).toContainText('Save Failed');
    await expect(dialog(page)).toContainText("Instances 'Out' and 'VBAN Stream 2' both send to 192.0.2.10:6980");
    await expect(page.locator('#instancesContainer')).toContainText('not saved yet');
    expect(applies).toEqual([]);
    expect(streams()).toEqual([out]);
  });

  test('a VBAN apply that fails is not reported as applied', async ({ page }) => {
    write(FILE, { instances: [stream(1, 'Desk')] });
    await openPage(page, 1, 500);
    await saveAndApply(page).click();
    await expect(dialog(page)).toContainText('Apply Failed');
    await expect(dialog(page)).toContainText('fpp-tests apply refusal');
  });
});
