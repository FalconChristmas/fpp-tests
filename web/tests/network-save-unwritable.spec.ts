import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { denying, preloadDeny, unpreloadDeny } from './fakedeny';
import { MEDIA, putFile, readFile, setSettingInFile, snapshotSettings } from './settings-file';
import { keepingFile } from './privacy-helpers';

// The Network page's DNS servers and global gateway when the player cannot
// write them (a file a stray root write left root's, a full card), and the
// API's own check of what it is given.  A player told "saved" that kept its
// old DNS or gateway has no Internet after the next network restart, and
// nothing says why.  Which files PHP can't write is fakedeny.ts's.

// The answer a save that was not written should get: not a stray failure.
test.use({ allowFailedRequests: [/^POST \/api\/network\/(dns|gateway) 5\d\d/] });

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const DNS = `${MEDIA}/config/dns`, GATEWAY = `${MEDIA}/config/gateway`;
const OLD_DNS = 'DNS1="192.0.2.53"\nDNS2=""\n', OLD_GATEWAY = 'GATEWAY="192.168.50.1"\n';

test.beforeAll(() => preloadDeny());
test.afterAll(() => unpreloadDeny());

let restoreSettings: () => void;
test.beforeEach(() => { restoreSettings = snapshotSettings(); });
test.afterEach(() => restoreSettings());

const kept = (fn: () => Promise<void>) => keepingFile(DNS, () => keepingFile(GATEWAY, async () => {
  putFile(DNS, OLD_DNS);
  putFile(GATEWAY, OLD_GATEWAY);
  await fn();
}));

test('DNS servers and a gateway that are not addresses are refused by the API, and the saved ones stay', async ({ request }) => {
  await kept(async () => {
    for (const bad of ['192.0.2.999', 'dns.example.com', '192.0.2.1"\nDNS2="198.51.100.1', '2001:db8::1', ' ']) {
      for (const data of [{ DNS1: bad, DNS2: '' }, { DNS1: '192.0.2.54', DNS2: bad }]) {
        const r = await request.post('/api/network/dns', { data });
        expect(r.status(), JSON.stringify(data)).toBe(400);
        expect((await r.json()).status, JSON.stringify(data)).toBe('ERROR: invalid DNS address');
      }
      const r = await request.post('/api/network/gateway', { data: { GATEWAY: bad } });
      expect(r.status(), JSON.stringify(bad)).toBe(400);
      expect(await r.json(), JSON.stringify(bad)).toEqual({ status: 'ERROR', message: 'Invalid gateway address' });
    }
    expect(readFile(DNS)).toBe(OLD_DNS);
    expect(readFile(GATEWAY)).toBe(OLD_GATEWAY);
    // The control: an address is saved.
    expect((await (await request.post('/api/network/gateway', { data: { GATEWAY: '192.168.50.2' } })).json()).status).toBe('OK');
    expect(readFile(GATEWAY)).toBe('GATEWAY="192.168.50.2"\n');
  });
});

// The page on an Advanced player with one static interface, which is the
// test's: nothing of the interface is saved.
async function open(page: Page) {
  setSettingInFile('uiLevel', '1');
  const config = { INTERFACE: 'eth0', PROTO: 'static', ADDRESS: '192.168.50.10', NETMASK: '255.255.255.0' };
  await page.route((u) => u.pathname.endsWith('/api/network/interface'), (route) => route.fulfill({ json: [
    { ifname: 'eth0', operstate: 'UP', config, addr_info: [{ family: 'inet', local: '192.168.50.10', prefixlen: 24 }] }] }));
  await page.route((u) => u.pathname.endsWith('/api/network/interface/eth0'), (route) =>
    route.fulfill({ json: route.request().method() === 'GET' ? config : { status: 'OK' } }));
  await page.goto('/networkconfig.php');
  await page.click('#tab-global-network-tab');
  await expect(page.locator('#global_gateway')).toHaveValue('192.168.50.1');
  await expect(page.locator('#dns1')).toHaveValue('192.0.2.53');
}
const growl = (page: Page, text: string) => page.locator('.jGrowl-notification', { hasText: text });

const SAVES = [
  ['gateway', GATEWAY, OLD_GATEWAY, '#global_gateway', '192.168.50.7', 'Global gateway configuration saved'],
  ['DNS server', DNS, OLD_DNS, '#dns1', '192.0.2.60', 'DNS configuration saved'],
] as const;

async function save(page: Page, what: string, field: string, value: string) {
  await page.fill(field, value);
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/network\/(dns|gateway)$/.test(new URL(r.url()).pathname));
  if (what === 'gateway') {
    await page.locator("input[value='Update Gateway']").click();
  } else {
    await page.click('#interface-settings-tab');
    await page.locator('input[value="Update Interface"]:visible').dispatchEvent('click');
  }
  await posted;
}

for (const [what, file, old, field, value, said] of SAVES) {
  test(`a new ${what} is saved, and the page says so (the control)`, async ({ page }) => {
    await kept(async () => {
      await open(page);
      await save(page, what, field, value);
      await expect(growl(page, said)).toBeVisible();
      expect(readFile(file)).toContain(value);
    });
  });

  test(`a new ${what} the player could not write is not said to be saved`, async ({ page }) => {
    await kept(async () => {
      await open(page);
      await denying({ write: [`${MEDIA}/config/`] }, async () => {
        await save(page, what, field, value);
        await page.waitForFunction(() => (window as any).jQuery.active === 0);
      });
      expect(readFile(file)).toBe(old);
      expect(await growl(page, said).count(), 'the page said it was saved').toBe(0);
      await expect(page.locator('.modal.show')).toContainText('Save Failed');
    });
  });
}
