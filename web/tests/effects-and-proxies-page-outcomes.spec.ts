import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { failApi } from './fail-api';
import { keepingFile } from './privacy-helpers';
import { MEDIA, readFile } from './settings-file';
import { PROXY_CONF, clearProxies, noLeases, offerLeases } from './proxy-controller';

// What the Effects and Proxies pages do with a request that fails, and the
// kinds of row their other tests have none of: a sequence among the effects,
// a proxy that is a DHCP client as well.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const TOAST = '.jGrowl-notification.alert';

test('a sequence is started from the Effects page as a sequence, in the background when asked', async ({ page }) => {
  const FILE = `${MEDIA}/sequences/fpp-tests-fx-seq.fseq`;
  await keepingFile(FILE, async () => {
    inPlayer('sh', '-c', `echo x > ${FILE}`);
    const sent: unknown[] = [];
    await page.route('**/api/command', (route) => {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ body: 'fpp-tests' });
    });
    await page.goto('/effects.php');
    await page.locator('#tblEffectLibrary tbody tr', { hasText: 'fpp-tests-fx-seq' }).locator('button', { hasText: 'Start' }).click();
    const dialog = page.locator('.modal.show');
    await expect(dialog).toBeVisible();
    await dialog.locator('#backgroundEffect').check();
    await dialog.getByRole('button', { name: /Start/ }).click();
    await expect.poll(() => sent.length).toBe(1);
    const { command, args } = sent[0] as { command: string; args: unknown[] };
    expect([command, ...args.map(String)]).toEqual(['FSEQ Effect Start', 'fpp-tests-fx-seq', '0', '1']);
  });
});

test('stopping the effects of an overlay model that does not stop says so', async ({ page }) => {
  await page.route('**/api/overlays/running', (route) => route.fulfill({
    json: [{ Name: 'fpp-tests-model', effect: { name: 'Bars' }, isActive: 1 }] }));
  await failApi(page, '/api/command', 500, { methods: ['POST'] });
  await page.goto('/effects.php');
  await page.locator('#tblOverlayEffectsBody button.stop-overlay-effects').first().click();
  await expect(page.locator('.modal.show')).toContainText('Error stopping effects on fpp-tests-model');
});

test.describe('the Proxies page', () => {
  const HOST = '192.0.2.61';
  const list = (page: Page, json: object[]) => page.route('**/api/proxies', (route) => (
    route.request().method() === 'GET' ? route.fulfill({ json }) : route.fallback()));

  test('says when the list cannot be read', async ({ page }) => {
    await failApi(page, '/api/proxies', 500);
    await page.goto('/proxies.php');
    await expect(page.locator(TOAST)).toContainText('Unable to get list of proxies');
  });

  test('says when saving fails, and still has the changes to save', async ({ page }) => {
    await failApi(page, '/api/proxies', 500, { methods: ['POST', 'DELETE'] });
    await list(page, [{ host: HOST, description: 'yard' }]);
    await page.goto('/proxies.php');
    const row = page.locator('#proxyTable .proxyRow');
    await row.locator('.description').fill('garden');
    await expect(page.locator('#btnSave .save-alert-icon')).toHaveCount(1);
    await page.locator('#btnSave').click();
    await expect(page.locator(TOAST)).toContainText('Failed to save all proxies');
    await expect(page.locator('#btnSave .save-alert-icon')).toHaveCount(1);
    await expect(row.locator('.description')).toHaveValue('garden');
  });

  test('says when removing the last one fails', async ({ page }) => {
    await failApi(page, '/api/proxies', 500, { methods: ['POST', 'DELETE'] });
    await list(page, []);
    await page.goto('/proxies.php');
    await page.evaluate(() => (window as any).SetProxies());
    await expect(page.locator(TOAST)).toContainText('Failed to remove all proxies');
  });

  test('a DHCP client that was added by hand has its rules once, with its description', async ({ request }) => {
    await keepingFile(PROXY_CONF, async () => {
      try {
        offerLeases([HOST, '192.0.2.62']);
        expect((await request.post('/api/proxies', { data: [{ host: HOST, description: 'yard' }] })).status()).toBe(200);
        const conf = readFile(PROXY_CONF);
        expect(conf.split(`RewriteRule ^${HOST}$ `).length - 1).toBe(1);
        expect(conf).toContain('# D:yard');
        // The control: one that was not added is there as a DHCP client.
        expect(conf.match(/# DHCP\n/g)).toHaveLength(1);
        expect(conf).toContain('RewriteRule ^192.0.2.62$ ');
      } finally {
        noLeases();
      }
    });
    clearProxies();
    await expect.poll(async () => (await request.get('/api/proxies').catch(() => null))?.status(), { timeout: 15_000 }).toBe(200);
  });
});
