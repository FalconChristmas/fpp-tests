import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { barrier, failApi, recordWrites } from './fail-api';

// The GPIO Inputs page (gpio.php) saves its gpioTriggers list, and the list
// is empty until api/configfile/gpio.json has answered.  Save is live from
// the start, and loadGPIOConfig() takes any failure, or an answer that is not
// a list, as no inputs at all, so a Save while the inputs are still loading,
// after their load failed, or with a damaged gpio.json writes [] over the
// file: every button and sensor input of the show gone, with "GPIO Triggers
// Saved" on the screen.  Only a 404 (no gpio.json yet) means no inputs.  The
// Scheduler had this and is fixed (3249896f3); this page is not yet
// (FUTURE.md, "Save before the config has loaded", item 5).

const API = '/api/configfile/gpio.json';
const FILE = 'api/configfile/gpio.json';
// As loadGPIOConfig()'s normalizeTrigger() leaves it, so a Save writes it
// back field for field.
const input = (pin: string, desc: string, volume: number) => ({
  pin, enabled: true, mode: 'gpio_pu', desc, debounceTime: 150, debounceEdge: 'falling',
  rising: [], falling: [{ command: 'Volume Set', args: [String(volume)] }], holdTime: 0, hold: [],
  ledPin: '', ledActiveHigh: true, ledIdleMode: 'off', ledPulseRateMs: 500,
  ledTriggerMode: 'follow_input', ledTriggerParam: 0, reEnableMode: 'always', reEnableDelay: 0,
});
const SAVED = [input('TF-1', 'fpp-tests start show', 10), input('TF-2', 'fpp-tests stop show', 20)];
const SEED = JSON.stringify(SAVED, null, 4);

let before: string | null = null;
let restartFlag = '0';
test.beforeEach(async ({ request }) => {
  const r = await request.get(FILE);
  before = r.ok() ? await r.text() : null;
  restartFlag = String((await (await request.get('/api/settings/restartFlag')).json()).value ?? '0');
  expect((await request.post(FILE, { data: Buffer.from(SEED) })).ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  if (before === null) await request.delete(FILE);
  else await request.post(FILE, { data: Buffer.from(before) });
  // A Save asks for a restart (SetRestartFlag(2)).
  await request.put('/api/settings/restartFlag', { data: restartFlag });
});

const onDisk = async (request: APIRequestContext) => (await request.get(FILE)).text();
const cards = (page: Page) => page.locator('.gpio-trigger-card');
const saveButton = (page: Page) => page.locator('input[value="Save"][onclick="saveGPIOInputs()"]');

// A click on Save as a user would make it, enabled or not: a disabled button
// takes the click and does nothing.
async function save(page: Page) {
  await saveButton(page).click({ force: true });
  await barrier(page);
}

test('a Save after the inputs loaded writes them back as they were', async ({ page, request }) => {
  const sent = recordWrites(page, API);
  await page.goto('/gpio.php');
  await expect(cards(page)).toHaveCount(SAVED.length, { timeout: 15_000 });
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === API);
  await saveButton(page).click();
  expect((await posted).ok()).toBe(true);
  expect(sent).toHaveLength(1);
  expect(JSON.parse(await onDisk(request))).toEqual(SAVED);
});

for (const fault of [500, 'abort'] as const) {
  test(`a Save after the inputs failed to load (${fault}) does not write an empty list over them`, async ({ page, request }) => {
    test.fail(true, 'a failed load is taken as no inputs, and Save writes [] (FUTURE.md)');
    const sent = recordWrites(page, API);
    const load = await failApi(page, API, fault);
    await page.goto('/gpio.php');
    await load.hit;
    await barrier(page);
    await save(page);
    expect(sent, 'Save posted over the saved inputs').toEqual([]);
    expect(await onDisk(request)).toBe(SEED);
  });
}

for (const fault of ['not-json', 'null'] as const) {
  test(`a Save after the inputs came back as something else (${fault}) leaves them as they were`, async ({ page, request }) => {
    test.fail(true, 'an answer that is not a list is taken as no inputs, and Save writes [] (FUTURE.md)');
    const sent = recordWrites(page, API);
    const load = await failApi(page, API, fault);
    await page.goto('/gpio.php');
    await load.hit;
    await barrier(page);
    await save(page);
    expect(sent, 'Save posted over the saved inputs').toEqual([]);
    expect(await onDisk(request)).toBe(SEED);
  });
}

test('a Save while the inputs are still loading does not write an empty list over them', async ({ page, request }) => {
  test.fail(true, 'Save is live during the load and writes the empty list (FUTURE.md)');
  const sent = recordWrites(page, API);
  const load = await failApi(page, API, 'hold');
  await page.goto('/gpio.php');
  await load.hit;
  await save(page);
  expect(sent, 'Save posted over the saved inputs').toEqual([]);
  expect(await onDisk(request)).toBe(SEED);

  // Once the inputs are on the page, Save saves them.
  load.release();
  await expect(cards(page)).toHaveCount(SAVED.length, { timeout: 15_000 });
  await expect(saveButton(page)).toBeEnabled();
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === API);
  await saveButton(page).click();
  expect((await posted).ok()).toBe(true);
  expect(JSON.parse(await onDisk(request))).toEqual(SAVED);
});

test('a Save with an unreadable gpio.json on the player leaves the file as it was', async ({ page, request }) => {
  test.fail(true, 'the damaged file fails to parse, is taken as no inputs, and Save writes [] (FUTURE.md)');
  // The file as a hand edit with a typo leaves it: not JSON.
  const broken = SEED.slice(0, -20);
  expect((await request.post(FILE, { data: Buffer.from(broken) })).ok()).toBe(true);
  const sent = recordWrites(page, API);
  const loaded = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === API);
  await page.goto('/gpio.php');
  await loaded;
  await barrier(page);
  await save(page);
  expect(sent, 'Save posted over the damaged file').toEqual([]);
  expect(await onDisk(request)).toBe(broken);
});
