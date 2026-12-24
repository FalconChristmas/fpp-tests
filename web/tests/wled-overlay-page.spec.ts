import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';

// The WLED-styled overlay page (www/wled/index.php).  The WLED phone app
// loads http://<player>/ with a "wled-native/<n>" User-Agent; Apache sends
// that, and ?wled=1, to /wled/ so the app shows a page it can drive instead
// of the full FPP UI (etc/apache2.site).  A browser asking for / gets the FPP
// UI as before.  The page reads the overlay models and effects from the API
// and invokes effects through /api/command.

const APP = 'wled-native/1.0 (fpp-tests)';

test('the WLED app asking for the player is sent to the overlay page', async ({ playwright, baseURL }) => {
  const app = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { 'User-Agent': APP } });
  try {
    for (const path of ['/', '/index.php']) {
      const r = await app.get(path, { maxRedirects: 0 });
      expect(r.status(), path).toBe(302);
      expect(new URL(r.headers()['location'], baseURL).pathname, path).toBe('/wled/');
    }
    // Only the front page: the app's own calls go where they were sent.
    const other = await app.get('/api/fppd/version', { maxRedirects: 0 });
    expect(other.status()).toBe(200);
  } finally {
    await app.dispose();
  }
});

test('?wled=1 opens the overlay page from a browser, which otherwise gets the FPP UI', async ({ request, baseURL }) => {
  const asked = await request.get('/?wled=1', { maxRedirects: 0 });
  expect(asked.status()).toBe(302);
  expect(new URL(asked.headers()['location'], baseURL).pathname).toBe('/wled/');
  const plain = await request.get('/', { maxRedirects: 0 });
  expect(plain.status()).toBe(200);
});

test('the overlay page lists the effects and says when there are no models', async ({ page }) => {
  await page.route('**/api/overlays/models', (route) => route.fulfill({ json: [] }));
  await page.goto('/wled/');
  await expect(page).toHaveTitle('FPP Overlay');
  await expect(page.locator('#modelSummary')).toHaveText('No models — configure first');
  await page.locator('.tablink[data-tab="tab-fx"]').click();
  await expect(page.locator('#tab-fx')).toHaveClass(/active/);
  // The effects come from fppd, the same list the Pixel Overlay page offers.
  const effects = (await (await page.request.get('/api/overlays/effects')).json()) as string[];
  expect(effects.length).toBeGreaterThan(0);
  await expect(page.locator('#effectList .item')).toHaveCount(effects.length, { timeout: 15_000 });
});

test("the overlay page's Info tab gives FPP's version, not the WLED one the API claims", async ({ page }) => {
  const status = await (await page.request.get('/api/system/status')).json();
  await page.goto('/wled/');
  await page.locator('.tablink[data-tab="tab-info"]').click();
  await expect(page.locator('#tab-info .row', { hasText: 'Version' })).toHaveText(`Version${status.version}`);
});

test('the overlay page offers each model in both pickers and names the first', async ({ page }) => {
  const models = [
    { Name: 'fpp-tests matrix', Type: 'Channel', ChannelCount: 300, StartChannel: 1, isActive: 0 },
    { Name: 'fpp-tests "arch" <1>', Type: 'Channel', ChannelCount: 150, StartChannel: 301, isActive: 0 },
  ];
  await page.route('**/api/overlays/models', (route) => route.fulfill({ json: models }));
  await page.goto('/wled/');
  for (const select of ['#modelSelectC', '#modelSelectE']) {
    await expect(page.locator(`${select} option`)).toHaveText(models.map((m) => m.Name));
  }
  await expect(page.locator('#modelSummary')).toContainText('fpp-tests matrix');
});

// Stop, against fppd: run-web.sh's player has one overlay model.
const MODEL = 'fpp-tests-matrix';

async function command(request: APIRequestContext, name: string, ...args: string[]) {
  const r = await request.post('/api/command', { data: { command: name, args } });
  expect(r.ok(), await r.text()).toBe(true);
}
const modelNow = async (request: APIRequestContext) => {
  const m = await (await request.get(`/api/overlays/model/${MODEL}`)).json();
  return { active: Number(m.isActive), effect: !!m.effectRunning };
};

test.describe('Stop', () => {
  test.skip(!container, 'needs the overlay model run-web.sh seeds the player with');

  test.afterEach(async ({ request }) => {
    await command(request, 'Overlay Model Effect', MODEL, 'Enabled', 'Stop Effects');
    await request.put(`/api/overlays/model/${MODEL}/state`, { data: { State: 0 } });
  });

  // Each way the page has of stopping an effect.
  const ways: Record<string, (page: Page) => Promise<void>> = {
    'the Stop button': async (page) => {
      await page.locator('.tablink[data-tab="tab-fx"]').click();
      await page.locator('#stopBtn').click();
    },
    'the power button': async (page) => {
      await expect(page.locator('#powerBtn')).toHaveClass(/\bon\b/);
      await page.locator('#powerBtn').click();
    },
    'the running list': async (page) => {
      await page.locator('.tablink[data-tab="tab-info"]').click();
      await page.locator('#runningBlock button').click();
    },
    'the Clear button': async (page) => {
      await page.locator('#clearBtn').click();
    },
  };
  for (const [way, stop] of Object.entries(ways)) {
    test(`${way} on the overlay page turns the model off`, async ({ page, request }) => {
      // Regression: f5e95f2c6.  It stopped the effect and left the model
      // enabled and blank, which covers a sequence with black.
      const desc = await (await request.get('/api/overlays/effects/Bars')).json();
      await command(request, 'Overlay Model Effect', MODEL, 'Enabled', 'Bars',
        ...desc.args.map((a: { default?: unknown }) => String(a.default ?? '')));
      await expect.poll(() => modelNow(request), { message: 'the control: running' }).toEqual({ active: 1, effect: true });
      await page.goto('/wled/');
      await expect(page.locator('#modelSummary')).toContainText(MODEL, { timeout: 15_000 });
      await stop(page);
      await expect.poll(() => modelNow(request), { timeout: 10_000 }).toEqual({ active: 0, effect: false });
    });
  }
});

// The page's presets are Command Presets, in a file with everyone else's.
const PRESETS = '**/api/configfile/commandPresets.json';
interface Preset { name: string; command?: string; args?: string[]; presetSlot?: number | null }
const presetFile = (): { commands: Preset[] } => ({
  commands: [
    { command: 'Volume Set', args: ['50'], name: 'Quiet', presetSlot: 1 },
    { command: 'Overlay Model Effect', args: [MODEL, 'Enabled', 'Bars'], name: 'Old look', presetSlot: null },
  ],
});

async function openPresets(page: Page) {
  await page.route('**/api/overlays/models', (route) => route.fulfill({
    json: [{ Name: MODEL, Type: 'Channel', ChannelCount: 150, StartChannel: 1, isActive: 0 }] }));
  await page.goto('/wled/');
  await page.locator('.tablink[data-tab="tab-fx"]').click();
  await page.locator('#effectList .item').first().click({ timeout: 15_000 });
  await page.locator('.tablink[data-tab="tab-presets"]').click();
}
async function savePreset(page: Page, name: string) {
  await page.locator('#presetName').fill(name);
  await page.locator('#savePresetBtn').click();
}

test('the overlay page writes no presets when it could not read them', async ({ page }) => {
  // Regression: 130c44260.  The page took a failed read for an empty file,
  // and the next save wrote that back: every other Command Preset was gone.
  let answer: 'file' | 'error' | 'cut short' = 'error';
  const written: unknown[] = [];
  await page.route(PRESETS, (route) => {
    if (route.request().method() === 'POST') {
      written.push(route.request().postDataJSON());
      return route.fulfill({ json: { Status: 'OK' } });
    }
    if (answer === 'error') return route.fulfill({ status: 500, body: 'no' });
    if (answer === 'cut short') return route.fulfill({ body: '{"commands":[' });
    return route.fulfill({ json: presetFile() });
  });
  await openPresets(page);
  await expect(page.locator('#presetList')).toContainText('Could not read the presets');
  for (answer of ['error', 'cut short'] as const) {
    // The page leaves its last message there.
    await page.locator('#status').evaluate((e) => { e.textContent = ''; });
    await savePreset(page, `after ${answer}`);
    await expect(page.locator('#status'), answer).toHaveText('Save failed');
    await expect(page.locator('#presetName'), 'the name is kept to try again').toHaveValue(`after ${answer}`);
  }
  // Read once, then lost before a delete.
  answer = 'file';
  await page.locator('.tablink[data-tab="tab-presets"]').click();
  await expect(page.locator('.preset-item')).toHaveCount(1);
  answer = 'error';
  page.on('dialog', (d) => d.accept());
  await page.locator('.preset-item .btn.danger').click();
  await expect(page.locator('#status')).toHaveText('Delete failed');
  await expect(page.locator('.preset-item')).toHaveCount(1);
  expect(written).toEqual([]);
});

test('a preset saved or deleted on the overlay page leaves the other Command Presets alone', async ({ page }) => {
  // Regression: 130c44260.  A save wrote back the list as it was when the
  // page was opened, without what had been added since.
  let file = presetFile();
  await page.route(PRESETS, (route) => {
    if (route.request().method() === 'POST') {
      file = route.request().postDataJSON();
      return route.fulfill({ json: { Status: 'OK' } });
    }
    return route.fulfill({ json: file });
  });
  await openPresets(page);
  await expect(page.locator('.preset-item .name')).toHaveText(['Old look']);
  // Added on the Command Presets page while this one was open.
  file.commands.push({ name: 'Added elsewhere' });
  await savePreset(page, 'New look');
  await expect(page.locator('#status')).toHaveText('Saved: New look');
  expect(file.commands.map((c) => c.name)).toEqual(['Quiet', 'Old look', 'Added elsewhere', 'New look']);
  expect(file.commands[0]).toEqual(presetFile().commands[0]);
  page.on('dialog', (d) => d.accept());
  await page.locator('.preset-item', { hasText: 'Old look' }).locator('.btn.danger').click();
  await expect(page.locator('#status')).toHaveText('Deleted: Old look');
  expect(file.commands.map((c) => c.name)).toEqual(['Quiet', 'Added elsewhere', 'New look']);
});

test('a preset saved on the overlay page is kept when the file holds an empty list', async ({ page }) => {
  // PHP writes an empty object as [].
  let written: { commands: Preset[] } | undefined;
  await page.route(PRESETS, (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    written = route.request().postDataJSON();
    return route.fulfill({ json: { Status: 'OK' } });
  });
  await openPresets(page);
  await savePreset(page, 'First look');
  await expect(page.locator('#status')).toHaveText('Saved: First look');
  expect(written!.commands?.map((c) => c.name)).toEqual(['First look']);
});

test('the first preset saved on the overlay page starts the file', async ({ page }) => {
  let written: { commands: { name: string }[] } | undefined;
  await page.route(PRESETS, (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ status: 404, json: {} });
    written = route.request().postDataJSON();
    return route.fulfill({ json: { Status: 'OK' } });
  });
  await openPresets(page);
  await expect(page.locator('#presetList')).toContainText('No overlay presets yet');
  await savePreset(page, 'First look');
  await expect(page.locator('#status')).toHaveText('Saved: First look');
  expect(written!.commands.map((c) => c.name)).toEqual(['First look']);
});

test('through /proxy the overlay page talks to the player it came from', async ({ page, baseURL }) => {
  // Regression: d932c521b.  Its URLs were /api/..., which from
  // /proxy/<host>/wled/ is the player in between.  The other player is this one, behind a route: what is asked
  // for outside the prefix is the fault.
  const PREFIX = '/proxy/192.0.2.10';
  const outside: string[] = [];
  const inside = new Set<string>();
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.pathname.startsWith(`${PREFIX}/`)) {
      outside.push(`${request.method()} ${url.pathname}`);
      return route.fulfill({ json: {} });
    }
    const path = url.pathname.slice(PREFIX.length);
    inside.add(`${request.method()} ${path}`);
    // Nothing is changed on the player, and it needs no presets file.
    if (request.method() !== 'GET') return route.fulfill({ json: { Status: 'OK' } });
    if (path.endsWith('/commandPresets.json')) return route.fulfill({ json: presetFile() });
    if (path === '/api/overlays/models') return route.fulfill({
      json: [{ Name: MODEL, Type: 'Channel', ChannelCount: 150, StartChannel: 1, isActive: 0 }] });
    return route.fulfill({ response: await route.fetch({ url: new URL(path + url.search, baseURL).href }) });
  });
  await page.goto(`${PREFIX}/wled/`);
  await expect(page.locator('#modelSummary')).toContainText(MODEL, { timeout: 15_000 });
  await page.locator('#fillBtn').click();
  await expect(page.locator('#status')).toHaveText('Filled');
  await page.locator('.tablink[data-tab="tab-fx"]').click();
  await page.locator('#effectList .item').first().click({ timeout: 15_000 });
  await page.locator('#runBtn').click();
  await page.locator('.tablink[data-tab="tab-presets"]').click();
  await savePreset(page, 'Proxied look');
  await expect(page.locator('#status')).toHaveText('Saved: Proxied look');
  await page.locator('.tablink[data-tab="tab-info"]').click();
  await expect.poll(() => [...inside]).toEqual(expect.arrayContaining([
    'GET /json/info', 'GET /api/overlays/effects', 'GET /api/overlays/running', 'POST /api/command',
    `PUT /api/overlays/model/${MODEL}/fill`, 'POST /api/configfile/commandPresets.json',
  ]));
  expect(outside).toEqual([]);
  const links = await page.locator('#tab-info a').evaluateAll((all) => all.map((a) => new URL((a as HTMLAnchorElement).href).pathname));
  expect(links).toEqual([`${PREFIX}/pixeloverlaymodels.php`, `${PREFIX}/effects.php`, `${PREFIX}/`]);
});
