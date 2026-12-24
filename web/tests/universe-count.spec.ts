import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';

// The count box and its Set button over the E1.31 / ArtNet / DDP rows of
// Channel Outputs and Channel Inputs (SetUniverseCount in fpp.js): fewer
// takes rows off the end, more adds rows that carry on from the last, and
// what is then saved is what fppd sends or listens for.

test.skip(!container, "changes the player's output and input config");

const OUT = '/api/channel/output/universeOutputs';
const IN = '/api/channel/output/universeInputs';
const EMPTY = { [OUT]: '{"channelOutputs": []}', [IN]: '{"channelInputs": []}' };

const before: Record<string, string> = {};
test.beforeEach(async ({ request }) => {
  for (const url of [OUT, IN]) {
    const r = await request.get(url);
    const text = r.ok() ? await r.text() : '';
    before[url] = !text || text.includes('File not found') ? EMPTY[url] : text;
  }
});
test.afterEach(async ({ request }) => {
  for (const url of [OUT, IN]) await request.post(url, { data: Buffer.from(before[url]) });
});

const universe = (id: number, extra: object = {}) => ({
  active: 1, description: `fpp-tests ${id}`, id, startChannel: 1 + (id - 1) * 510, universeCount: 1, channelCount: 510,
  type: 1, address: `192.0.2.${id}`, priority: 0, monitor: 0, deDuplicate: 0, ...extra,
});
const outputs = (universes: object[]) => ({ channelOutputs: [{ type: 'universes', enabled: 1, interface: 'eth0', threaded: 1,
  startChannel: 1, channelCount: -1, universes }] });

const rows = (page: Page) => page.locator('#tblUniversesBody > tr');

async function openOutputs(page: Page, request: APIRequestContext, universes: object[]) {
  expect((await request.post(OUT, { data: outputs(universes) })).ok()).toBe(true);
  page.on('dialog', (d) => d.accept());
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-e131-tab').click();
  await expect(rows(page)).toHaveCount(universes.length, { timeout: 15_000 });
}

async function setCount(page: Page, n: number) {
  await page.locator('#txtUniverseCount').fill(String(n));
  await page.locator('#btnUniverseCount').click();
  await expect(rows(page)).toHaveCount(n);
  await expect(page.locator('#txtUniverseCount')).toHaveValue(String(n));
}

async function save(page: Page, url: string) {
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === url);
  await page.locator('#frmUniverses input[value="Save"]:not(.Zebra_Pin_Clone *)').click();
  expect((await posted).ok()).toBe(true);
}

test('a smaller Outputs Count takes the last rows off, and saves the first ones as they were', async ({ page, request }) => {
  const four = [universe(1), universe(2, { type: 0, address: '', priority: 50 }), universe(3, { active: 0 }), universe(4)];
  await openOutputs(page, request, four);
  const first = (await (await request.get(OUT)).json()).channelOutputs[0].universes.slice(0, 2);
  await setCount(page, 2);
  await save(page, OUT);
  const now = (await (await request.get(OUT)).json()).channelOutputs[0].universes;
  expect(now).toHaveLength(2);
  for (const i of [0, 1]) expect(now[i]).toMatchObject(first[i]);
});

// Regression: fpp 4e170e6d9.  A copied row had the type and pacing rate the last
// row was drawn with, not the ones just picked in its selects.
test('rows added by a bigger Outputs Count are of the type chosen on the last row, before it was saved', async ({ page, request }) => {
  await openOutputs(page, request, [universe(1)]);
  await rows(page).nth(0).locator('select.universeType').selectOption('3'); // ArtNet unicast
  await setCount(page, 3);
  await save(page, OUT);
  const now = (await (await request.get(OUT)).json()).channelOutputs[0].universes;
  expect(now.map((u: any) => [u.type, u.id, u.startChannel, u.address])).toEqual([
    [3, 1, 1, '192.0.2.1'], [3, 2, 511, '192.0.2.1'], [3, 3, 1021, '192.0.2.1']]);
});

// Regression: fpp 4e170e6d9.
test('rows added by a bigger Outputs Count have the pacing rate just picked on the last row', async ({ page, request }) => {
  const level = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
  await request.put('/api/settings/uiLevel', { data: '1' });
  try {
    await openOutputs(page, request, [universe(1)]);
    await rows(page).nth(0).locator('select.pacingRate').selectOption('30');
    await setCount(page, 3);
    await save(page, OUT);
    const now = (await (await request.get(OUT)).json()).channelOutputs[0].universes;
    expect(now.map((u: any) => u.pacingRate)).toEqual([30, 30, 30]);
  } finally {
    await request.put('/api/settings/uiLevel', { data: level || '0' });
  }
});

test('the first Inputs Count makes that many inputs, one after another, saved as inputs', async ({ page, request }) => {
  expect((await request.post(IN, { data: { channelInputs: [] } })).ok()).toBe(true);
  const outputsBefore = await (await request.get(OUT)).text();
  page.on('dialog', (d) => d.accept());
  await page.goto('/channelinputs.php');
  await expect(page.locator('#btnSaveUniverses')).toBeEnabled({ timeout: 15_000 });
  await setCount(page, 3);
  await save(page, IN);
  const now = await (await request.get(IN)).json();
  expect(now.channelInputs).toHaveLength(1);
  expect(now.channelInputs[0].type).toBe('universes');
  expect(now.channelInputs[0].universes.map((u: any) => [u.active, u.id, u.startChannel, u.channelCount])).toEqual([
    [1, 1, 1, 512], [1, 2, 513, 512], [1, 3, 1025, 512]]);
  expect(await (await request.get(OUT)).text(), 'the outputs are left alone').toBe(outputsBefore);
});

// Regression: fpp 747394f05. Every added row got universe 0 too.  DDP has no universe number.
test('rows added after an ArtNet output on universe 0 count up from it', async ({ page, request }) => {
  for (const [type, ids] of [[3, [0, 1, 2]], [4, [0, 0, 0]]] as const) {
    await openOutputs(page, request, [universe(1, { type, id: 0 })]);
    await setCount(page, 3);
    await save(page, OUT);
    const now = (await (await request.get(OUT)).json()).channelOutputs[0].universes;
    expect(now.map((u: any) => u.id), `type ${type}`).toEqual(ids);
    page.removeAllListeners('dialog');
  }
});
