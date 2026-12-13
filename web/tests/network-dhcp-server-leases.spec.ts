import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { WLAN, addWlan, calls, clearCalls, iwLink, realSyntaxErrors, removeStubs, removeWlan, stub } from './wifi-stubs';

// An interface running FPP's DHCP server (the hotspot, or a show network) as
// GET /api/network/interface/<if> reports it for the Network page: its static
// leases, read back from the leases file the save writes, and the leases the
// server has handed out right now (systemd-networkd's DHCPServer.Leases over
// D-Bus, each with the MAC the client sent), less those that are just the
// static ones.  Also a wireless adapter's link rates.  busctl is
// wifi-stubs.ts's stand-in, answering only at the interface's networkd object.
// (network-config-page.spec.ts: the page showing and saving static leases.)

test.skip(!container, 'adds an interface and stand-in tools inside the run-web.sh container');

const CONFIG = `/home/fpp/media/config`;

test.beforeEach(() => {
  addWlan();
  inPlayer('sh', '-c', `printf 'INTERFACE="${WLAN}"\\nPROTO="static"\\nADDRESS="192.168.8.1"\\nNETMASK="255.255.255.0"\\n` +
    `GATEWAY="192.168.8.254"\\nDHCPSERVER="1"\\nDHCPOFFSET="100"\\nDHCPPOOLSIZE="50"\\n' > ${CONFIG}/interface.${WLAN}`);
});
test.afterEach(() => {
  removeStubs();
  removeWlan();
  inPlayer('rm', '-f', `${CONFIG}/interface.${WLAN}`, `${CONFIG}/leases.${WLAN}`);
});

const bytes = (s: string, sep: string, base: number) => s.split(sep).map((b) => parseInt(b, base));
const macClientId = (mac: string) => [1, ...bytes(mac, ':', 16)];
// An RFC 4361 client ID (type 255: IAID + DUID), as systemd-networkd and
// dhcpcd send by default; this one's DUID is a UUID (DUID-UUID), so it
// carries no MAC.
const duidClientId = [255, 0, 0, 0, 1, 0, 4, 0x8f, 0x3a, 0x51, 0x02, 0x6c, 0x4e, 0x4b, 0x1d, 0x9a, 0x77, 0x21, 0x5e, 0x0b, 0x6d, 0x33, 0xc4];

// busctl --json=short get-property ... DHCPServer Leases, as systemd 257
// answers it (shape taken from a live networkd DHCP server): per lease
// [AF_INET, client ID, address, gateway, chaddr (16 bytes), expiry].
const leases = (list: Array<{ ip: string; mac: string; clientId?: number[] }>) => JSON.stringify({
  type: 'a(uayayayayt)',
  data: list.map(({ ip, mac, clientId }) => [2, clientId ?? macClientId(mac), bytes(ip, '.', 10), [0, 0, 0, 0],
    [...(mac ? bytes(mac, ':', 16) : [0, 0, 0, 0, 0, 0]), ...Array(10).fill(0)], 149910480018]),
}) + '\n';

// The stand-in answers only at the interface's own networkd object, so a
// wrong object path gets no leases.
function stubLeases(json: string) {
  const ifindex = inPlayer('cat', `/sys/class/net/${WLAN}/ifindex`).trim();
  stub('busctl', [[`--timeout=3 --json=short get-property org.freedesktop.network1 /org/freedesktop/network1/link/_3${ifindex} *`, json]]);
}

test("the static leases are read back, and the current ones are listed less those that are static", async ({ request }) => {
  inPlayer('sh', '-c', `printf '[DHCPServerStaticLease]\\nMACAddress=02:00:00:00:08:10\\nAddress=192.168.8.10\\n\\n` +
    `[DHCPServerStaticLease]\\nAddress=192.168.8.11\\nMACAddress=02:00:00:00:08:11\\n\\n' > ${CONFIG}/leases.${WLAN}`);
  stubLeases(leases([
    { ip: '192.168.8.10', mac: '02:00:00:00:08:10' }, // the static lease, taken by its own device
    { ip: '192.168.8.11', mac: '02:00:00:00:08:99' }, // the static address, but another device has it
    { ip: '192.168.8.120', mac: '02:00:00:00:08:20' }, // from the pool
  ]));
  stub('iw', [[`dev ${WLAN} link*`, iwLink('fpp-tests-ap', -40)]]);
  clearCalls();

  const r = await (await request.get(`/api/network/interface/${WLAN}`)).json();
  expect(r.status, JSON.stringify(r)).toBe('OK');
  expect(r.StaticLeases).toEqual({ '192.168.8.10': '02:00:00:00:08:10', '192.168.8.11': '02:00:00:00:08:11' });
  expect(r.CurrentLeases).toEqual({ '192.168.8.11': '02:00:00:00:08:99', '192.168.8.120': '02:00:00:00:08:20' });
  // The gateway is global now, not the interface's.
  expect(r).not.toHaveProperty('GATEWAY');
  expect(r).toMatchObject({ PROTO: 'static', ADDRESS: '192.168.8.1', DHCPSERVER: '1' });
  // And the link, from iw: its SSID and both bit rates.
  expect(r).toMatchObject({ CurrentSSID: 'fpp-tests-ap', CurrentRate: '72.2', CurrentTXRate: '72.2', CurrentRXRate: '65.0' });
  expect(realSyntaxErrors(), calls().join('\n')).toEqual([]);
});

test("a lease's MAC comes from the DHCP server, whatever client ID it sent, and is blank only when it has none", async ({ request }) => {
  // Regression: fpp e292985e3 ("entries" as a lease's MAC). Each MAC came from
  // the ARP cache, and a client that took a lease but had not talked to the
  // player since was not in it: arp's "no match found" line gave "entries",
  // and ticking that row on the Network page failed the whole save. The
  // client ID would not help for clients that send a DUID. The MAC is now
  // the one the client sent in its DHCP requests, which networkd keeps with
  // the lease; with none, it is blank (and the page won't make it static).
  stubLeases(leases([
    { ip: '192.168.8.101', mac: '02:00:00:00:08:01' },
    { ip: '192.168.8.108', mac: '02:00:00:77:00:bb', clientId: duidClientId },
    // A MAC client ID that isn't its hardware address (a client may send any).
    { ip: '192.168.8.110', mac: '02:00:00:00:08:0a', clientId: macClientId('02:00:00:00:99:99') },
    { ip: '192.168.8.109', mac: '', clientId: duidClientId },
  ]));
  stub('iw');
  clearCalls();

  const r = await (await request.get(`/api/network/interface/${WLAN}`)).json();
  expect(r.CurrentLeases).toEqual({
    '192.168.8.101': '02:00:00:00:08:01', '192.168.8.108': '02:00:00:77:00:bb',
    '192.168.8.110': '02:00:00:00:08:0a', '192.168.8.109': '',
  });
  expect(realSyntaxErrors(), calls().join('\n')).toEqual([]);
});

test('with no leases file and nothing handed out, both lists are empty', async ({ request }) => {
  stubLeases(leases([]));
  stub('iw');
  const r = await (await request.get(`/api/network/interface/${WLAN}`)).json();
  expect(r.StaticLeases).toEqual([]);
  expect(r.CurrentLeases).toEqual([]);
});

test("when networkd can't be asked, there are no current leases and nothing breaks", async ({ request }) => {
  stub('busctl'); // answers nothing, as busctl does when networkd is not running
  stub('iw');
  clearCalls();
  const r = await (await request.get(`/api/network/interface/${WLAN}`)).json();
  expect(r.status).toBe('OK');
  expect(r.CurrentLeases).toEqual([]);
  // It did ask.
  expect(calls().filter((c) => c.startsWith('busctl ')), calls().join('\n')).toHaveLength(1);
});

test('an interface without the DHCP server has no lease lists, and runs nothing for them', async ({ request }) => {
  inPlayer('sh', '-c', `sed -i 's/^DHCPSERVER=.*/DHCPSERVER="0"/' ${CONFIG}/interface.${WLAN}`);
  stub('busctl');
  stub('iw');
  const r = await (await request.get(`/api/network/interface/${WLAN}`)).json();
  expect(r.status).toBe('OK');
  expect(r).not.toHaveProperty('StaticLeases');
  expect(r).not.toHaveProperty('CurrentLeases');
  expect(calls().filter((c) => c.startsWith('busctl '))).toEqual([]);
});
