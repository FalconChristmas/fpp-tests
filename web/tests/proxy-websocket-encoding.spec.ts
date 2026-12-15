import { test, expect } from './fixtures';
import http from 'http';
import { container, inPlayer, playerAddress } from './container';
import { writeFile } from './pw-helpers';
import {
  MEDIA, apacheSystemctl, clearProxies, noLeases, offerLeases, realSystemctl, startController, stopController,
} from './proxy-controller';

// How /proxy/<host>/ treats a WebSocket under /api, and the escaping of a
// path (+, ?, %20) outside /api, for a saved proxy and for a DHCP client.
// Companion to proxy-rules.spec.ts: the same Apache, the same controller
// (proxy-controller.ts), what the controller receives is pinned.
//
// The raw-path /proxy/<private address>/api/<x> rules in etc/apache2.site
// (8cfd748ca, FPP issue #3263) come BEFORE the saved proxies' per-host
// rules and the DHCP rules.  55bed7563 moved the WebSocket rules into those
// per-host files, so a WebSocket to /proxy/<host>/api/... meets the plain
// http [P,L,NE] rule first.

test.skip(!container, 'puts a controller next to the run-web.sh container');

let ctl = '';
test.beforeAll(() => {
  ctl = startController();
});
test.afterAll(() => {
  stopController();
  noLeases();
  realSystemctl();
  clearProxies();
});
test.beforeEach(() => {
  noLeases();
  realSystemctl();
  clearProxies();
});

// Straight to the player, the request line exactly as given (Node's
// http.get would keep it too, but this makes it plain that nothing here
// re-escapes the path).
function get(path: string): Promise<{ status: number; body: string }> {
  const base = test.info().project.use.baseURL!;
  return new Promise((resolve, reject) => {
    http.get(new URL(base), { agent: false, path }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    }).on('error', reject);
  });
}

// What the controller answered for /proxy/<path>, or Apache's status.
async function reached(path: string): Promise<string> {
  const r = await get(`/proxy/${path}`);
  return r.status === 200 ? r.body : `HTTP ${r.status}`;
}

async function save(request: any, proxies: Array<{ host: string; description?: string }>) {
  const r = await request.post('/api/proxies', { data: proxies });
  expect(r.status(), await r.text()).toBe(200);
}

// Same helper as proxy-rules.spec.ts: the first message of a WebSocket
// opened in the browser to /proxy/<path>, "refused" or "timed out".
async function wsMessage(page: any, path: string): Promise<string> {
  await page.goto('/api/system/info');
  return page.evaluate(
    ([p]: string[]) => new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://${location.host}${p}`);
      const timer = setTimeout(() => resolve('timed out'), 10_000);
      ws.onmessage = (e) => { clearTimeout(timer); ws.close(); resolve(String(e.data)); };
      ws.onerror = () => { clearTimeout(timer); resolve('refused'); };
    }),
    [`/proxy/${path}`],
  );
}

// The two ways a host is a DHCP client.
//  lease:  a lease the player offered, written into proxy-config.conf with
//          the next save (the saved list has another host, so the lease is
//          the only way ctl is reached).
//  subnet: fppinit's rules for the DHCP server's /24
//          (config/dhcp-proxy-config.conf), as in proxy-rules.spec.ts.
async function asLease(request: any) {
  offerLeases([ctl]);
  await save(request, [{ host: '192.0.2.50' }]);
  inPlayer('apache2ctl', 'graceful');
}
let subnetIface = '';
async function asSubnet() {
  apacheSystemctl();
  const net = playerAddress().ip.split('.').slice(0, 3).join('.');
  subnetIface = `${MEDIA}/config/interface.eth9`;
  writeFile(subnetIface, `INTERFACE="eth9"\nPROTO="static"\nADDRESS="${net}.1"\nNETMASK="255.255.255.0"\nDHCPSERVER="1"\n`);
  inPlayer('sh', '-c', 'timeout 120 /opt/fpp/src/fppinit setupNetwork > /dev/null 2>&1 || true');
}
function endSubnet() {
  if (!subnetIface) return;
  inPlayer('sh', '-c', `rm -f ${subnetIface} ${MEDIA}/config/dhcp-proxy-config.conf /etc/systemd/network/10-eth9.network; apache2ctl graceful`);
  subnetIface = '';
}
test.afterEach(() => endSubnet());

const modes: Array<[string, (request: any) => Promise<void>]> = [
  ['a saved proxy', async (request) => { await save(request, [{ host: ctl }]); inPlayer('apache2ctl', 'graceful'); }],
  ['a DHCP lease', asLease],
  ['the DHCP server\'s subnet', async () => asSubnet()],
];

for (const [label, setup] of modes) {
  test.describe(label, () => {
    test(`the control: a WebSocket outside /api reaches the controller (${label})`, async ({ page, request }) => {
      // Guards the test below: the upgrade works at all for this kind of host.
      await setup(request);
      await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
      expect(await wsMessage(page, `${ctl}/ws`)).toBe('controller:80:/ws');
    });

    test(`a WebSocket under /api reaches the controller (${label})`, async ({ page, request }) => {
      // Regression: 55bed7563 (fpp) moved the WebSocket rules into the
      // per-host files, which come after 8cfd748ca's raw-path http [P,L,NE]
      // /api/<x> rules in etc/apache2.site, so an upgrade under /api was
      // handed to mod_proxy_http and refused.  10.5 had one catch-all
      // upgrade rule ahead of everything.  The /api rules now leave an
      // upgrade to the per-host ws:// rules.  No FPP page opens a socket
      // under /api; a controller's own UI could.
      await setup(request);
      await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
      expect(await wsMessage(page, `${ctl}/api/ws`)).toBe('controller:80:/api/ws');
    });
  });
}

// '+', '?' and %20 outside /api.  8cfd748ca sends /api/<x> on as the client
// escaped it (NE); the saved proxies' rules and the DHCP rules hand on the
// path mod_rewrite decoded.  The controller's answer names the request path
// it got.
//
// Until 83019784e (fpp) an escaped '+' arrived as a bare '+' (a FPP
// controller reads that as a space, so the file or model is not found),
// and an escaped '?' was refused with a 403: mod_rewrite will not hand on a
// path whose decoded %3F it would turn into a query ("AH10508: Unsafe URL
// with %3f URL rewritten without UnsafeAllow3F").  Only /api/<x> had the
// raw-path rules; the saved proxies, the leases and the DHCP subnet have
// them too now.
const outside: Array<[string, string, string]> = [
  // [what, sent, the controller should receive]
  ['an escaped plus', 'media/a%2Bb.mp3', 'media/a%2Bb.mp3'],
  ['an escaped question mark', 'a%3Fb', 'a%3Fb'],
  ['a plus', 'media/a+b.mp3', 'media/a+b.mp3'],
  ['an escaped space', 'media/a%20b.mp3', 'media/a%20b.mp3'],
  ['a query string', 'media/a.mp3?x=%2B1&y=a+b', 'media/a.mp3?x=%2B1&y=a+b'],
];

for (const [label, setup] of modes) {
  test.describe(`escaping, ${label}`, () => {
    for (const [what, sent, received] of outside) {
      test(`${what} outside /api reaches the controller as sent (${label})`, async ({ request }) => {
        // Guards: another player's media file or model with '+', '?' or a
        // space in its name, reached through /proxy outside /api (a file
        // under /media, a page).  8cfd748ca fixed only /api/<x> (%2B became
        // '+', read as a space; %3F cut the path); 83019784e the rest.
        // Pinned: the controller must receive what the client sent.
        await setup(request);
        await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
        expect(await reached(`${ctl}/api/a%2Bb`), 'the control: /api/<x> keeps its escaping')
          .toBe('controller:80:/api/a%2Bb');
        expect(await reached(`${ctl}/${sent}`)).toBe(`controller:80:/${received}`);
      });
    }
  });
}

test('a bare /api reaches a host on the DHCP server\'s subnet as /api', async () => {
  // A Falcon handed its address by the player's DHCP server, not saved on
  // the Proxies page: fppinit's subnet rules (dhcp-proxy-config.conf) are
  // what reach it.  Until the fix the site's raw-path /api rules, ahead of
  // them, sent a bare /api on as /api/ (#3263).
  await asSubnet();
  await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
  expect(await reached(`${ctl}/api`)).toBe('controller:80:/api');
  expect(await reached(`${ctl}/api?x=%2B1`)).toBe('controller:80:/api?x=%2B1');
  expect(await reached(`${ctl}/api/a%2Bb`)).toBe('controller:80:/api/a%2Bb');
});

test('a saved proxy sends /apifoo on as /apifoo, not /api/foo', async ({ request }) => {
  // Regression: 8cfd748ca's rules took "/api" followed by anything and
  // passed it on as /api/<rest>, so 10.6 sent /apifoo as /api/foo.  Only
  // /api/<x> is taken by the raw-path rules now, and the saved proxy's own
  // rule hands /apifoo on as it is (10.5 behaviour).
  await save(request, [{ host: ctl }]);
  inPlayer('apache2ctl', 'graceful');
  await expect.poll(() => reached(`${ctl}/fpp-tests`)).toBe('controller:80:/fpp-tests');
  expect(await reached(`${ctl}/apifoo`)).toBe('controller:80:/apifoo');
  expect(await reached(`${ctl}/apifoo/bar`)).toBe('controller:80:/apifoo/bar');
});

test('with no saved proxy a bare /api still arrives as /api/', async () => {
  // Pre-existing 10.5 behaviour, kept on purpose: with the host not saved
  // (a controller on the private network, reached only through the generic
  // "/api/?(.*)" rules at the end of the /proxy block), a bare /api is
  // passed on as /api/.  Only a saved proxy's own rule gives /api (the
  // Falcon V5 case in proxy-rules.spec.ts); the narrowing for FPP issue
  // #3263 deliberately leaves these generic rules alone.
  expect(await reached(`${ctl}/api`)).toBe('controller:80:/api/');
  expect(await reached(`${ctl}/api/fpp-tests`), 'the control').toBe('controller:80:/api/fpp-tests');
});
