import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { barrier, dismissDialogs, failApi, recordWrites } from './fail-api';

// The Output Processors page (outputprocessors.php) builds what Save writes
// from its table, and the table is empty until api/channel/output/processors
// has answered.  Save is live from the start, and GetOutputProcessors()'s
// .fail() only shows a dialog, so a Save while the processors are still
// loading, or after their load failed, writes an empty list over
// outputprocessors.json: every remap, brightness and colour order fppd
// applies to the show's output gone, with "Output Processors Table saved" on
// the screen.  A damaged file (api/channel/output/processors answers 200
// {"status":"OK"}, no list) does the same.  The Scheduler had this and is
// fixed (3249896f3); this page is not yet (FUTURE.md, "Save before the config
// has loaded", item 3).

const API = '/api/channel/output/processors';
const FILE = 'api/configfile/outputprocessors.json';
const NO_MODEL = '<Use Start Channel>';
const SAVED = [
  { type: 'Brightness', active: 1, description: 'fpp-tests dim', model: NO_MODEL, start: 4, count: 60, brightness: 40, gamma: 2.2 },
  { type: 'Set Value', active: 0, description: 'fpp-tests set', model: NO_MODEL, start: 10, count: 3, value: 128 },
];
const SEED = JSON.stringify({ outputProcessors: SAVED }, null, 4);

let before: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get(FILE);
  before = r.ok() ? await r.text() : null;
  expect((await request.post(FILE, { data: Buffer.from(SEED) })).ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  if (before === null) await request.delete(FILE);
  else await request.post(FILE, { data: Buffer.from(before) });
});

const onDisk = async (request: APIRequestContext) => (await request.get(FILE)).text();
const rows = (page: Page) => page.locator('#outputProcessorsBody > tr');
const saveButton = (page: Page) => page.locator('input[type=button][value=Save]');

// A click on Save as a user would make it, after closing what the page said,
// enabled or not: a disabled button takes the click and does nothing.
async function save(page: Page) {
  await dismissDialogs(page);
  await saveButton(page).click({ force: true });
  await barrier(page);
}

test('a Save after the processors loaded writes them back as they were', async ({ page, request }) => {
  const sent = recordWrites(page, API);
  await page.goto('/outputprocessors.php');
  await expect(rows(page)).toHaveCount(SAVED.length, { timeout: 15_000 });
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === API);
  await saveButton(page).click();
  expect((await posted).ok()).toBe(true);
  expect(sent).toHaveLength(1);
  expect(JSON.parse(await onDisk(request))).toEqual({ outputProcessors: SAVED });
});

for (const fault of [500, 'abort'] as const) {
  test(`a Save after the processors failed to load (${fault}) does not write an empty list over them`, async ({ page, request }) => {
    test.fail(true, 'the failed load leaves an empty table and Save posts it (FUTURE.md)');
    const sent = recordWrites(page, API);
    const load = await failApi(page, API, fault);
    await page.goto('/outputprocessors.php');
    await load.hit;
    await barrier(page);
    await save(page);
    expect(sent, 'Save posted over the saved processors').toEqual([]);
    expect(await onDisk(request)).toBe(SEED);
  });
}

for (const fault of ['not-json', 'null'] as const) {
  test(`a Save after the processors came back as something else (${fault}) leaves them as they were`, async ({ page, request }) => {
    test.fail(true, 'an answer with no list leaves an empty table and Save posts it (FUTURE.md)');
    const sent = recordWrites(page, API);
    const load = await failApi(page, API, fault);
    await page.goto('/outputprocessors.php');
    await load.hit;
    await barrier(page);
    await save(page);
    expect(sent, 'Save posted over the saved processors').toEqual([]);
    expect(await onDisk(request)).toBe(SEED);
  });
}

test('a Save while the processors are still loading does not write an empty list over them', async ({ page, request }) => {
  test.fail(true, 'Save is live during the load and posts the empty table (FUTURE.md)');
  const sent = recordWrites(page, API);
  const load = await failApi(page, API, 'hold');
  await page.goto('/outputprocessors.php');
  await load.hit;
  await save(page);
  expect(sent, 'Save posted over the saved processors').toEqual([]);
  expect(await onDisk(request)).toBe(SEED);

  // Once the processors are on the page, Save saves them.
  load.release();
  await expect(rows(page)).toHaveCount(SAVED.length, { timeout: 15_000 });
  await expect(saveButton(page)).toBeEnabled();
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === API);
  await saveButton(page).click();
  expect((await posted).ok()).toBe(true);
  expect(JSON.parse(await onDisk(request))).toEqual({ outputProcessors: SAVED });
});

test('a Save with an unreadable outputprocessors.json on the player leaves the file as it was', async ({ page, request }) => {
  test.fail(true, 'the damaged file is answered as {"status":"OK"}, the page throws on it, and Save posts an empty table (FUTURE.md)');
  // The file as a hand edit with a typo leaves it: not JSON.
  const broken = SEED.slice(0, -20);
  expect((await request.post(FILE, { data: Buffer.from(broken) })).ok()).toBe(true);
  const sent = recordWrites(page, API);
  const loaded = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === API);
  await page.goto('/outputprocessors.php');
  await loaded;
  await barrier(page);
  await save(page);
  expect(sent, 'Save posted over the damaged file').toEqual([]);
  expect(await onDisk(request)).toBe(broken);
});
