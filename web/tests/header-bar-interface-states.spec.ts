import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { php } from './privacy-helpers';
import { putFile } from './settings-file';

// The color and text of each network interface in the header bar.
// Regression: 8ab5891d8 and fe49e2b15 (fpp PR #3296).  Green: nothing looks wrong.  Yellow: connected, without the address
// it should have.  Red: set up to be connected, and isn't.  Not listed: not in
// use.  Yellow and red were never shown on Linux: they were looked for in the
// kernel's flags, which say nothing about DHCP or static addressing.
//
// The header tests edit the interfaces in the status answer, one per case.
// The status WebSocket is held open without sending anything, so the page
// keeps polling api/system/status.

type Iface = Record<string, unknown>;

const inet = (local: string) => ({ family: 'inet', local, prefixlen: 24 });
const V6 = { family: 'inet6', local: 'fe80::1', prefixlen: 64 };
const SELF = [inet('169.254.9.9'), V6];
const NORMAL = [inet('10.0.0.5'), V6];
const NO_IPV4 = [V6];

const LINKED = { flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], operstate: 'UP' };
const UNPLUGGED = { flags: ['NO-CARRIER', 'BROADCAST', 'MULTICAST', 'UP'], operstate: 'DOWN' };
// As a BeagleBone reported its port with no cable in (#2145)
const UNKNOWN = { flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], operstate: 'UNKNOWN' };

const DHCP = { config: { PROTO: 'dhcp' } };
const STATIC = { config: { PROTO: 'static', ADDRESS: '10.0.0.5' } };
const COLORLIGHT = { colorLight: true };

async function openWithInterfaces(page: Page, interfaces: Iface[]) {
  await page.routeWebSocket('**/fppdws', () => {});
  await page.route('**/api/system/status**', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.interfaces = interfaces;
    return route.fulfill({ response, json });
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/index.php');
}

// What the header lists: interface name -> "color icon text"
const shown = (page: Page) => page.locator('#header_IPs .ipTooltip').evaluateAll((spans) =>
  Object.fromEntries(spans.map((s) => {
    const icon = s.querySelector('i')?.classList;
    const color = [['text-success', 'green'], ['text-warning', 'yellow'], ['text-danger', 'red']]
      .find(([c]) => icon?.contains(c))?.[1];
    const kind = !icon ? 'signal' : [['fa-network-wired', 'wired'], ['fa-wifi', 'wifi'], ['fa-broadcast-tower', 'tower']]
      .find(([c]) => icon.contains(c))?.[1];
    const text = s.querySelector('.divIPAddress')?.textContent?.replace(/^: /, '');
    return [s.getAttribute('ifname'), [color, kind, text].filter(Boolean).join(' ')];
  })));

// Each case: the interface's name, its fields, and what is listed for it
// (null: nothing).  Compared as a whole, so an interface that should not be
// listed fails too.
async function expectHeader(page: Page, cases: [string, Iface, string | null][]) {
  await openWithInterfaces(page, cases.map(([ifname, fields]) => ({ ifname, ...fields })));
  const want = Object.fromEntries(cases.filter(([, , w]) => w !== null).map(([ifname, , w]) => [ifname, w]));
  await expect.poll(() => shown(page), { timeout: 15_000 }).toEqual(want);
}

const tooltip = (page: Page, ifname: string) => page.locator(`#header_IPs .ipTooltip[ifname="${ifname}"]`);

test('a wired interface is yellow without its address and red when a static one is unplugged', async ({ page }) => {
  await expectHeader(page, [
    ['eth10', { ...LINKED, ...DHCP, addr_info: NORMAL }, 'green wired 10.0.0.5'],
    ['eth11', { ...LINKED, addr_info: SELF }, 'yellow wired 169.254.9.9'],
    ['eth12', { ...LINKED, ...DHCP, addr_info: NO_IPV4 }, 'yellow wired No IP'],
    ['eth13', { ...LINKED, addr_info: NO_IPV4 }, 'green wired No IP'],
    ['eth14', { ...UNPLUGGED, ...STATIC, addr_info: [] }, 'red wired 10.0.0.5'],
    ['eth15', { ...UNPLUGGED, ...DHCP, addr_info: [] }, null],
    ['eth16', { ...UNPLUGGED, addr_info: [] }, null],
    // A 169.254 address that was set on purpose, or beside a real one, is fine.
    ['eth17', { ...LINKED, config: { PROTO: 'static', ADDRESS: '169.254.9.9' }, addr_info: SELF }, 'green wired 169.254.9.9'],
  ]);
  await expect(tooltip(page, 'eth11')).toHaveAttribute('data-bs-title', 'IP: 169.254.9.9/24 (self-assigned)');
  await expect(tooltip(page, 'eth12')).toHaveAttribute('data-bs-title', 'No IPv4 address received from DHCP');
  await expect(tooltip(page, 'eth14')).toHaveAttribute('data-bs-title', 'IP: 10.0.0.5 (static) - not connected');
});

test('a ColorLight port is green without an address and red when unplugged', async ({ page }) => {
  // Its receiver cards take raw Ethernet frames, so a working port normally
  // has no address, or only a self-assigned one (#1645).
  await expectHeader(page, [
    ['eth10', { ...COLORLIGHT, ...LINKED, addr_info: NORMAL }, 'green wired 10.0.0.5'],
    ['eth11', { ...COLORLIGHT, ...LINKED, addr_info: SELF }, 'green wired 169.254.9.9'],
    ['eth12', { ...COLORLIGHT, ...LINKED, ...DHCP, addr_info: NO_IPV4 }, 'green wired No IP'],
    ['eth13', { ...COLORLIGHT, ...LINKED, addr_info: NO_IPV4 }, 'green wired No IP'],
    ['eth14', { ...COLORLIGHT, ...UNPLUGGED, ...STATIC, addr_info: [] }, 'red wired 10.0.0.5'],
    ['eth15', { ...COLORLIGHT, ...UNPLUGGED, ...DHCP, addr_info: [] }, 'red wired No link'],
    ['eth16', { ...COLORLIGHT, ...UNPLUGGED, addr_info: [] }, 'red wired No link'],
    // Cards that are never queried (firmware version set by hand) send nothing.
    ['eth17', { ...COLORLIGHT, ...UNKNOWN, rxPackets: 0, addr_info: SELF }, 'green wired 169.254.9.9'],
    // The controls: the same without the flag.
    ['eth18', { ...LINKED, addr_info: SELF }, 'yellow wired 169.254.9.9'],
    ['eth19', { ...UNPLUGGED, ...DHCP, addr_info: [] }, null],
  ]);
  await expect(tooltip(page, 'eth15')).toHaveAttribute('data-bs-title', 'ColorLight output - not connected');
});

test('an interface whose link state is unknown goes by whether it ever received a packet', async ({ page }) => {
  await expectHeader(page, [
    ['eth10', { ...UNKNOWN, rxPackets: 0, addr_info: NORMAL }, 'green wired 10.0.0.5'],
    ['eth11', { ...UNKNOWN, rxPackets: 0, addr_info: SELF }, null],
    ['eth12', { ...UNKNOWN, rxPackets: 9, addr_info: SELF }, 'yellow wired 169.254.9.9'],
    ['eth13', { ...UNKNOWN, ...DHCP, rxPackets: 0, addr_info: NO_IPV4 }, null],
    ['eth14', { ...UNKNOWN, ...DHCP, rxPackets: 9, addr_info: NO_IPV4 }, 'yellow wired No IP'],
    ['eth15', { ...UNKNOWN, rxPackets: 9, addr_info: NO_IPV4 }, null],
    // VPN tunnels report UNKNOWN too.
    ['tailscale0', { ...UNKNOWN, rxPackets: 9, addr_info: [inet('100.64.0.1')] }, 'green wired 100.64.0.1'],
    ['wg0', { ...UNKNOWN, rxPackets: 9, addr_info: NO_IPV4 }, null],
  ]);
});

test('a Wi-Fi interface with no address or no connection has a colored Wi-Fi icon', async ({ page }) => {
  const wifi = { wifi: { level: -60, unit: 'dBm', desc: 'fair' } };
  await expectHeader(page, [
    ['wlan0', { ...wifi, ...LINKED, addr_info: NORMAL }, 'signal 10.0.0.5'],
    ['wlan1', { ...wifi, ...LINKED, addr_info: SELF }, 'signal 169.254.9.9'],
    ['wlan2', { ...wifi, ...LINKED, config: { PROTO: 'dhcp', SSID: 'home' }, addr_info: NO_IPV4 }, 'yellow wifi No IP'],
    ['wlan3', { ...wifi, ...UNPLUGGED, config: { PROTO: 'static', ADDRESS: '10.0.0.5', SSID: 'home' }, addr_info: [] }, 'red wifi 10.0.0.5'],
    ['wlan4', { ...wifi, ...UNPLUGGED, config: { PROTO: 'static', ADDRESS: '10.0.0.5', SSID: '' }, addr_info: [] }, null],
    ['wlan5', { ...wifi, ...LINKED, addr_info: [inet('192.168.8.1')] }, 'tower 192.168.8.1'],
  ]);
});

test("a Mac's interface is yellow with a self-assigned address, unless ColorLight uses it", async ({ page }) => {
  // A Mac reports no operstate or saved config.
  const mac = { flags: ['DYNAMIC'] };
  await expectHeader(page, [
    ['en0', { ...mac, addr_info: NORMAL }, 'green wired 10.0.0.5'],
    ['en1', { ...mac, addr_info: SELF }, 'yellow wired 169.254.9.9'],
    ['en2', { ...mac, ...COLORLIGHT, addr_info: SELF }, 'green wired 169.254.9.9'],
  ]);
});

// The two fields the API adds for this.  The player has eth0, which is UP, and
// fpp-guard0 (scripts/net_guard.py), which like any dummy interface is UNKNOWN.
test.describe('the interfaces the API reports', () => {
  test.skip(!container, 'runs PHP inside the run-web.sh container');

  const OUTPUTS = '/tmp/fpp-tests-ifstates-outputs.json';
  test.afterEach(() => { inPlayer('rm', '-f', OUTPUTS); });

  // With an outputs file of the test's own
  const call = (fn: string) => JSON.parse(php(`$settings['channelOutputsJSON'] = '${OUTPUTS}';
echo '@@', json_encode(${fn}());`).split('@@')[1]);
  const list = (): Iface[] => call('network_list_interfaces_obj');
  const flagged = () => {
    const all = list();
    // The control: both interfaces are listed.
    expect(all.map((i) => i.ifname)).toEqual(expect.arrayContaining(['eth0', 'fpp-guard0']));
    return all.filter((i) => 'colorLight' in i).map((i) => [i.ifname, i.colorLight]);
  };
  const matrix = (fields: Iface) => ({ type: 'LEDPanelMatrix', subType: 'ColorLight5a75', enabled: 1, interface: 'eth0', ...fields });
  const outputs = (...channelOutputs: Iface[]) => putFile(OUTPUTS, JSON.stringify({ channelOutputs }));

  test('flag the ports that enabled ColorLight matrices use', () => {
    outputs(matrix({}));
    expect(flagged()).toEqual([['eth0', true]]);
    outputs(matrix({}), matrix({ interface: 'fpp-guard0' }));
    expect(flagged(), 'two matrices').toEqual([['eth0', true], ['fpp-guard0', true]]);
    outputs(matrix({ enabled: 0 }));
    expect(flagged(), 'disabled').toEqual([]);
    outputs(matrix({ subType: 'RGBMatrix' }));
    expect(flagged(), 'another panel type').toEqual([]);
    // None saved: fppd's default, which this player doesn't have.
    outputs(matrix({ interface: undefined }));
    expect(call('network_colorlight_interfaces')).toEqual(['eth1']);
  });

  test('are still listed when the outputs file is missing or damaged', () => {
    expect(flagged(), 'missing').toEqual([]);
    for (const content of ['', '{"channelOutputs": [', 'null', '{"channelOutputs": "x"}', '{"channelOutputs": [null, 5]}']) {
      putFile(OUTPUTS, content);
      expect(flagged(), JSON.stringify(content)).toEqual([]);
    }
  });

  test('give the packets received only where the link state is unknown', () => {
    const all = list();
    expect(all.find((i) => i.ifname === 'fpp-guard0')).toMatchObject({
      operstate: 'UNKNOWN',
      rxPackets: Number(inPlayer('cat', '/sys/class/net/fpp-guard0/statistics/rx_packets')),
    });
    const eth0 = all.find((i) => i.ifname === 'eth0');
    expect(eth0).toMatchObject({ operstate: 'UP' });
    expect(eth0).not.toHaveProperty('rxPackets');
  });
});
