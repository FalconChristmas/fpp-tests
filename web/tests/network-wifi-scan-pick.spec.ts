import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { WLAN, addWlan, removeWlan } from './wifi-stubs';
import { setSettingInFile, snapshotSettings } from './settings-file';

// Picking a network from the Network page's scan, up to what Update Interface
// then sends.  A player on Wi-Fi alone that is sent the wrong password, WPA3
// for a WPA2 network, or a key for an open one drops off the network.  The
// scan and the saved config are answered here; nothing is saved.
//
// Coverage: no fix is behind these.

test.skip(!container, 'adds a wireless adapter to the run-web.sh player');

let restoreSettings: () => void;
test.beforeAll(() => addWlan());
test.afterAll(() => removeWlan());
test.beforeEach(() => { restoreSettings = snapshotSettings(); setSettingInFile('uiLevel', '1'); });
test.afterEach(() => restoreSettings());

const net = (SSID: string, signal: number, security?: string) =>
  ({ SSID, signal: `${signal}.00 dBm`, ...(security ? { encrypted: true, security } : {}) });
const NETWORKS = [
  net('fpp-tests-home', -65, 'WPA2'),
  net('fpp-tests-six', -45, 'WPA3'),
  net('fpp-tests-both', -55, 'WPA3 WPA2'),
  net('fpp-tests-old', -75, 'WPA'),
  net('fpp-tests-open', -90),
  // The same network from a second, nearer access point.
  net('fpp-tests-home', -58, 'WPA2'),
];

async function open(page: Page, scan: () => { status?: number; json?: object }) {
  const posts: any[] = [];
  const scans: string[] = [];
  page.on('dialog', (d) => d.accept());
  await page.route((u) => u.pathname.endsWith(`/api/network/interface/${WLAN}`), (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { INTERFACE: WLAN, PROTO: 'dhcp', SSID: 'fpp-tests-home', PSKSet: true, HIDDEN: '0', WPA3: '0' } });
    }
    posts.push(JSON.parse(route.request().postData()!));
    return route.fulfill({ json: { status: 'OK' } });
  });
  await page.route((u) => u.pathname.endsWith(`/api/network/wifi/scan/${WLAN}`), (route) => {
    scans.push(route.request().url());
    return route.fulfill(scan());
  });
  await page.goto('/networkconfig.php');
  await page.click(`#${WLAN}-tab`);
  await expect(page.locator(`#eth_ssid_${WLAN}`)).toHaveValue('fpp-tests-home', { timeout: 15_000 });
  await page.locator('.refresh-networks-btn:visible').click();
  return { posts, scans };
}
const rows = (page: Page) => page.locator(`#wifiNetworksList_${WLAN} tr`);
const pick = (page: Page, ssid: string) => rows(page).filter({ hasText: ssid }).click();
const psk = (page: Page) => page.locator(`#eth_psk_${WLAN}`);
async function update(page: Page, posts: any[]) {
  const n = posts.length;
  await page.locator('input[value="Update Interface"]:visible').click();
  await expect.poll(() => posts.length).toBe(n + 1);
  return posts[n];
}

test('the scan lists each network once, strongest first, with its security, and marks the one in use', async ({ page }) => {
  await open(page, () => ({ json: { status: 'OK', networks: NETWORKS } }));
  await expect(rows(page)).toHaveCount(5);
  const cells = await rows(page).evaluateAll((trs) => trs.map((tr) => [...tr.children].map((td) => td.textContent!.trim())));
  expect(cells).toEqual([
    ['fpp-tests-six', '▮▮▮▮ -45dBm', 'WPA3'],
    ['fpp-tests-both', '▮▮▮▯ -55dBm', 'WPA3'],
    ['fpp-tests-home', '▮▮▮▯ -58dBm', 'WPA2'],
    ['fpp-tests-old', '▮▯▯▯ -75dBm', 'WPA'],
    ['fpp-tests-open', '▯▯▯▯ -90dBm', 'Open'],
  ]);
  await expect(page.locator(`#wifiNetworksList_${WLAN} tr.table-primary`)).toHaveText(/fpp-tests-home/);
  await expect(page.locator(`#wifiNetworksList_${WLAN} i[title="Currently configured"]`)).toHaveCount(1);
});

test('the network in use picked again keeps its saved password; an open one clears it', async ({ page }) => {
  const { posts } = await open(page, () => ({ json: { status: 'OK', networks: NETWORKS } }));
  await pick(page, 'fpp-tests-home');
  await expect(psk(page)).toBeVisible();
  // Something else has to change for Update to send anything.
  await page.locator(`#eth_hidden_${WLAN}`).check();
  const kept = await update(page, posts);
  expect(kept).toMatchObject({ SSID: 'fpp-tests-home', WPA3: false });
  expect(kept, 'the saved password would be overwritten').not.toHaveProperty('PSK');

  await psk(page).fill('typed and then not wanted');
  await pick(page, 'fpp-tests-open');
  await expect(psk(page)).toBeHidden();
  expect(await update(page, posts)).toMatchObject({ SSID: 'fpp-tests-open', PSK: '', WPA3: false });
});

for (const [ssid, wpa3] of [['fpp-tests-six', true], ['fpp-tests-both', false], ['fpp-tests-old', false]] as const) {
  test(`${ssid} picked asks for its password and is sent ${wpa3 ? 'as WPA3' : 'without WPA3'}`, async ({ page }) => {
    const { posts } = await open(page, () => ({ json: { status: 'OK', networks: NETWORKS } }));
    // From the other kind first, so the box has to be changed either way.
    await pick(page, wpa3 ? 'fpp-tests-old' : 'fpp-tests-six');
    await pick(page, ssid);
    await expect(psk(page)).toBeFocused();
    await psk(page).fill('fpp-tests password');
    expect(await update(page, posts)).toMatchObject({ SSID: ssid, PSK: 'fpp-tests password', WPA3: wpa3 });
  });
}

test('a scan that is held back says why, one that fails says so, and Refresh scans again', async ({ page }) => {
  let answer: { status?: number; json?: object } = { json: { status: 'Blocked', message: 'fpp-tests <b>hotspot</b> in use' } };
  const { scans } = await open(page, () => answer);
  await expect(rows(page)).toHaveText(['fpp-tests <b>hotspot</b> in use']);
  answer = { status: 500 };
  await page.locator('.refresh-networks-btn:visible').click();
  await expect(rows(page)).toHaveText(['Scan failed']);
  const n = scans.length;
  answer = { json: { status: 'OK', networks: NETWORKS } };
  await page.locator('.refresh-networks-btn:visible').click();
  await expect(rows(page)).toHaveCount(5);
  expect(scans.length).toBe(n + 1);
  // The network that was set is still set.
  await expect(page.locator(`#eth_ssid_${WLAN}`)).toHaveValue('fpp-tests-home');
});
