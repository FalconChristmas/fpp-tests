import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The Proxies page names each DHCP client in its Description column.  It asks
// the client for /api/system/info, which only an FPP answers, so every pixel
// controller used to read "DHCP - System Type not recognised".  One that does
// not answer is now named from the systems MultiSync knows, else by the
// description saved for it, else "DHCP - not identified" (fpp #3469).
//
// The leases, the clients' answers and MultiSync's list are all the test's.

type System = { address: string; type: string; typeId: number; hostname: string; lastSeen: number };
type Client = { host: string; description?: string; answers?: object };

const FALCON = { type: 'Falcon F16v4', typeId: 0x88 };
const PI = { type: 'Raspberry Pi 4', typeId: 13 };

async function openProxies(page: Page, clients: Client[], systems: System[] | null) {
  await page.route('**/api/proxies', (route) => route.fulfill({
    json: clients.map((c) => ({ host: c.host, description: c.description ?? '', dhcp: true, pending: false })),
  }));
  await page.route('**/api/fppd/multiSyncSystems', (route) => systems
    ? route.fulfill({ json: { systems } })
    : route.fulfill({ status: 503, body: 'fppd is not running' }));
  for (const c of clients) {
    await page.route(`**/proxy/${c.host}/api/system/info`, (route) => c.answers
      ? route.fulfill({ json: c.answers })
      : route.fulfill({ status: 502, body: 'no such page' }));
  }
  await page.goto('/proxies.php');
}

const description = (page: Page, host: string) => page.locator(`#dhcpDesc_${host.replace(/\./g, '_')}`);

test('a DHCP client that is not an FPP is named by what MultiSync knows of it', async ({ page }) => {
  await openProxies(page, [
    { host: '192.0.2.21' }, { host: '192.0.2.22' }, { host: '192.0.2.23' }, { host: '192.0.2.24' },
  ], [
    { address: '192.0.2.21', ...FALCON, hostname: '<img src=x onerror=window.__fppTestsName=1>', lastSeen: 100 },
    // a controller with no name of its own is listed under its address
    { address: '192.0.2.22', type: 'SanDevices', typeId: 0xff, hostname: '192.0.2.22', lastSeen: 100 },
    // an FPP that would not answer the page, e.g. for its UI password
    { address: '192.0.2.23', ...PI, hostname: 'porch', lastSeen: 100 },
    // answers HTTP, but MultiSync could not tell what it is
    { address: '192.0.2.24', type: 'Unknown', typeId: 0, hostname: '192.0.2.24', lastSeen: 100 },
  ]);
  await expect(description(page, '192.0.2.21')).toHaveText('DHCP (Falcon F16v4: <img src=x onerror=window.__fppTestsName=1>)');
  await expect(description(page, '192.0.2.21').locator('img')).toHaveCount(0);
  await expect(description(page, '192.0.2.22')).toHaveText('DHCP (SanDevices)');
  await expect(description(page, '192.0.2.23')).toHaveText('DHCP (Raspberry Pi 4: porch)');
  await expect(description(page, '192.0.2.24')).toHaveText('DHCP - not identified');
});

test('an address MultiSync lists more than once goes by its newest entry', async ({ page }) => {
  // fppd adds an entry when the name at an address changes, and keeps the old
  // one, listed first, until it has not been seen for two hours.
  await openProxies(page, [{ host: '192.0.2.31' }, { host: '192.0.2.32' }, { host: '192.0.2.33' }], [
    { address: '192.0.2.31', ...FALCON, hostname: 'shed', lastSeen: 100 },
    { address: '192.0.2.31', ...FALCON, hostname: 'garage', lastSeen: 200 },
    // the lease went from a controller to an FPP
    { address: '192.0.2.32', ...FALCON, hostname: 'shed', lastSeen: 100 },
    { address: '192.0.2.32', ...PI, hostname: 'porch', lastSeen: 200 },
    // seen in the same second: the one added last
    { address: '192.0.2.33', ...FALCON, hostname: 'shed', lastSeen: 200 },
    { address: '192.0.2.33', ...FALCON, hostname: 'garage', lastSeen: 200 },
  ]);
  await expect(description(page, '192.0.2.31')).toHaveText('DHCP (Falcon F16v4: garage)');
  await expect(description(page, '192.0.2.32')).toHaveText('DHCP (Raspberry Pi 4: porch)');
  await expect(description(page, '192.0.2.33')).toHaveText('DHCP (Falcon F16v4: garage)');
});

test('a DHCP client that answers as an FPP goes by its own host name, whatever MultiSync lists', async ({ page }) => {
  await openProxies(page, [{ host: '192.0.2.41', answers: { HostName: 'porch' } }], [
    { address: '192.0.2.41', ...FALCON, hostname: 'shed', lastSeen: 100 },
  ]);
  await expect(description(page, '192.0.2.41')).toHaveText('DHCP (FPP Instance: porch)');
});

test('a DHCP client nothing identifies keeps its saved description, with fppd stopped too', async ({ page }) => {
  const clients = [
    { host: '192.0.2.51', description: 'Mega <b>Tree</b>' },
    { host: '192.0.2.52', description: ' ' },
    { host: '192.0.2.53' },
    { host: '192.0.2.54', answers: { HostName: 'porch' } },
  ];
  for (const systems of [[], null]) {
    await page.unrouteAll();
    await openProxies(page, clients, systems);
    // the last two first: the saved description is there before any answer is
    await expect(description(page, '192.0.2.53')).toHaveText('DHCP - not identified');
    await expect(description(page, '192.0.2.54')).toHaveText('DHCP (FPP Instance: porch)');
    await expect(description(page, '192.0.2.52')).toHaveText('DHCP - not identified');
    await expect(description(page, '192.0.2.51')).toHaveText('Mega <b>Tree</b>');
  }
});
