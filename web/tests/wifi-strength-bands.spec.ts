import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { cleanupPipeWire, fakeWifiAdapters } from './pw-helpers';
import { WLAN, WLAN_ADDR, addWlan, calls, iwLink, realSyntaxErrors, removeStubs, removeWlan, stub } from './wifi-stubs';

// The Wi-Fi signal the player reports for itself (network_wifi_strength_obj()):
// what the header bar and MultiSync draw their bars from, and where a user
// looks when a remote drops out.  The adapters are found by their phy80211
// link in sysfs, which the player has none of, so php-fpm is given some
// (fakeWifiAdapters()); the signal is what the stand-in iw answers.

test.skip(!container, 'adds an interface and stand-in tools inside the run-web.sh container');

test.beforeEach(() => {
  addWlan();
  fakeWifiAdapters([WLAN]);
});
test.afterEach(() => {
  removeStubs();
  cleanupPipeWire();
  removeWlan();
});

test('each signal level is given its percentage and its word, and no connection is weak at 0', async ({ request }) => {
  const read = async (link: string) => {
    stub('iw', [[`dev ${WLAN} link`, link]]);
    const r = await request.get('/api/network/wifi/strength');
    expect(r.status()).toBe(200);
    const list = await r.json();
    expect(list.map((w: any) => w.interface)).toEqual([WLAN]);
    return [list[0].level, list[0].link, list[0].desc];
  };
  // Either side of each limit; the percentage is 2 * (dBm + 100), 0 to 100.
  for (const [dBm, pct, desc] of [
    [-30, 100, 'excellent'], [-49, 100, 'excellent'], [-50, 100, 'good'], [-59, 82, 'good'],
    [-60, 80, 'fair'], [-69, 62, 'fair'], [-70, 60, 'weak'], [-95, 10, 'weak'], [-110, 0, 'weak'],
  ] as const) {
    expect(await read(iwLink('fpp-tests-home', dBm)), `${dBm} dBm`).toEqual([dBm, pct, desc]);
  }
  expect(await read('Not connected.\n')).toEqual([0, 0, 'weak']);
  expect(realSyntaxErrors(), calls().join('\n')).toEqual([]);
});

test("the header shows a Wi-Fi adapter's bars beside its address, and a wired one has none", async ({ page, request }) => {
  stub('iw', [[`dev ${WLAN} link`, iwLink('fpp-tests-home', -65)]]);
  const { interfaces } = await (await request.get('/api/system/status')).json();
  const named = (n: string) => interfaces.find((i: any) => i.ifname === n);
  expect(named(WLAN)?.wifi).toMatchObject({ interface: WLAN, level: -65, unit: 'dBm', desc: 'fair' });
  expect(named('eth0')).toBeTruthy();
  expect(named('eth0').wifi).toBeUndefined();

  await page.goto('/index.php');
  const wifi = page.locator(`#header_IPs .ipTooltip[ifname="${WLAN}"]`).first();
  await expect(wifi).toContainText(WLAN_ADDR, { timeout: 15_000 });
  await expect(wifi.locator('img[src*="wifi-"]')).toHaveAttribute('src', 'images/redesign/wifi-fair.svg');
  // The picture named is one FPP has.
  expect(inPlayer('sh', '-c', 'for d in excellent good fair weak; do test -s /opt/fpp/www/images/redesign/wifi-$d.svg || echo $d; done').trim()).toBe('');
  await expect(page.locator('#header_IPs .ipTooltip[ifname="eth0"] img[src*="wifi-"]')).toHaveCount(0);
});
