import { test, expect } from './fixtures';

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
