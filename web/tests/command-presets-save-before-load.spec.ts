import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { barrier, failApi, recordWrites } from './fail-api';

// The Command Presets page (commandPresets.php) builds what Save writes from
// its table, and the table is empty until api/configfile/commandPresets.json
// has answered.  Save is live from the start, and LoadCommands() has no
// .fail() and returns quietly on an answer with no commands in it, so a Save
// while the presets are still loading, after their load failed, or with a
// damaged commandPresets.json writes {"commands": []} over the file: every
// preset the schedule, GPIO inputs and buttons trigger by name gone, with
// "Commands saved." on the screen.  Only a 404 (no file yet) means no
// presets.  The Scheduler had this and is fixed (3249896f3); this page is not
// yet (FUTURE.md, "Save before the config has loaded", item 4).

const API = '/api/configfile/commandPresets.json';
const FILE = 'api/configfile/commandPresets.json';
// As the page saves a preset that is not sent over MultiSync: no multisyncHosts.
const preset = (name: string, volume: number, presetSlot = 0) => ({
  name, command: 'Volume Set', args: [String(volume)], multisyncCommand: false, presetSlot,
});
const SAVED = [preset('fpp-tests quiet', 10), preset('fpp-tests loud', 90, 2)];
const SEED = JSON.stringify({ commands: SAVED }, null, 2);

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
const rows = (page: Page) => page.locator('#tblCommandsBody > tr');
const saveButton = (page: Page) => page.locator('button[value="Save"]:visible').first();

// A click on Save as a user would make it, enabled or not: a disabled button
// takes the click and does nothing.  SaveCommands() posts synchronously, but
// the barrier is cheap and keeps this right if it stops doing so.
async function save(page: Page) {
  await saveButton(page).click({ force: true });
  await barrier(page);
}

test('a Save after the presets loaded writes them back as they were', async ({ page, request }) => {
  const sent = recordWrites(page, API);
  await page.goto('/commandPresets.php');
  await expect(rows(page)).toHaveCount(SAVED.length, { timeout: 15_000 });
  await expect(rows(page).nth(1).locator('.cmdTmplName')).toHaveValue('fpp-tests loud');
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === API);
  await saveButton(page).click();
  expect((await posted).ok()).toBe(true);
  expect(sent).toHaveLength(1);
  expect(JSON.parse(await onDisk(request))).toEqual({ commands: SAVED });
});

for (const fault of [500, 'abort'] as const) {
  test(`a Save after the presets failed to load (${fault}) does not write an empty list over them`, async ({ page, request }) => {
    test.fail(true, 'a failed load is ignored, and Save writes the empty table (FUTURE.md)');
    const sent = recordWrites(page, API);
    const load = await failApi(page, API, fault);
    await page.goto('/commandPresets.php');
    await load.hit;
    await barrier(page);
    await save(page);
    expect(sent, 'Save posted over the saved presets').toEqual([]);
    expect(await onDisk(request)).toBe(SEED);
  });
}

for (const fault of ['not-json', 'null'] as const) {
  test(`a Save after the presets came back as something else (${fault}) leaves them as they were`, async ({ page, request }) => {
    test.fail(true, 'an answer with no commands leaves the table empty, and Save writes it (FUTURE.md)');
    const sent = recordWrites(page, API);
    const load = await failApi(page, API, fault);
    await page.goto('/commandPresets.php');
    await load.hit;
    await barrier(page);
    await save(page);
    expect(sent, 'Save posted over the saved presets').toEqual([]);
    expect(await onDisk(request)).toBe(SEED);
  });
}

test('a Save while the presets are still loading does not write an empty list over them', async ({ page, request }) => {
  test.fail(true, 'Save is live during the load and writes the empty table (FUTURE.md)');
  const sent = recordWrites(page, API);
  const load = await failApi(page, API, 'hold');
  await page.goto('/commandPresets.php');
  await load.hit;
  await save(page);
  expect(sent, 'Save posted over the saved presets').toEqual([]);
  expect(await onDisk(request)).toBe(SEED);

  // Once the presets are on the page, Save saves them.
  load.release();
  await expect(rows(page)).toHaveCount(SAVED.length, { timeout: 15_000 });
  await expect(saveButton(page)).toBeEnabled();
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === API);
  await saveButton(page).click();
  expect((await posted).ok()).toBe(true);
  expect(JSON.parse(await onDisk(request))).toEqual({ commands: SAVED });
});

test('a Save with an unreadable commandPresets.json on the player leaves the file as it was', async ({ page, request }) => {
  test.fail(true, 'the damaged file fails to parse, the failure is ignored, and Save writes the empty table (FUTURE.md)');
  // The file as a hand edit with a typo leaves it: not JSON.
  const broken = SEED.slice(0, -20);
  expect((await request.post(FILE, { data: Buffer.from(broken) })).ok()).toBe(true);
  const sent = recordWrites(page, API);
  const loaded = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === API);
  await page.goto('/commandPresets.php');
  await loaded;
  await barrier(page);
  await save(page);
  expect(sent, 'Save posted over the damaged file').toEqual([]);
  expect(await onDisk(request)).toBe(broken);
});
