import { test, expect } from './fixtures';
import http from 'http';
import { container, inPlayer } from './container';
import { startController, stopController } from './proxy-controller';

// A player whose web UI is not on port 80 (a desktop install) says so in its
// pings (v5), and fppd lists that as its "port" in /api/fppd/multiSyncSystems.
// The UI puts the port in its URLs: /proxy/<address>:<port>/api/ (the rules
// in etc/apache2.site), and the PHP that calls other players looks it up in
// that same list (fppUrlHostPort() in www/common.php).  The controller answers
// on 80 and on 8080, naming the port each answer came from
// (proxy-controller.ts), and plays the desktop player here.
//
// Feature: 4d9a9d239 ("feat(multisync): the web UI can run on a port other than 80").

test.skip(!container, 'puts a controller next to the run-web.sh container');

let ctl = '';
test.beforeAll(() => {
  ctl = startController();
});
test.afterAll(() => {
  if (ctl) ping(ctl, null);
  stopController();
});

// A MultiSync ping from `ip`, sent to the player's fppd from inside its
// container: v5 carrying `port`, or v4 (no port: an FPP on 80) for null.
function ping(ip: string, port: number | null) {
  const py = `
import socket, struct, sys
ip, port = sys.argv[1], sys.argv[2]
v5 = port != '-'
extra = bytes([5 if v5 else 4, 0, 0x70]) + struct.pack('>HH', 10, 0) + bytes([0x08])
extra += bytes(int(o) for o in ip.split('.'))
extra += b'desktop'.ljust(65, b'\\0') + b'10.0'.ljust(41, b'\\0') + b'Mac'.ljust(41, b'\\0')
extra += bytes(121) + bytes(14) + bytes(65)
if v5:
    extra += struct.pack('>H', int(port))
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.sendto(b'FPPD' + bytes([4]) + struct.pack('<H', len(extra)) + extra, ('127.0.0.1', 32320))
`;
  inPlayer('python3', '-c', py, ip, port === null ? '-' : String(port));
}

// From outside the player on a connection of its own, redirects not followed.
function get(path: string): Promise<{ status: number; body: string }> {
  const base = test.info().project.use.baseURL!;
  return new Promise((resolve, reject) => {
    http.get(new URL(path, base), { agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    }).on('error', reject);
  });
}

async function reached(path: string): Promise<string> {
  const r = await get(path);
  return r.status === 200 ? r.body : `HTTP ${r.status}`;
}

async function listedPort(request: any): Promise<number | undefined> {
  const systems = await (await request.get('/api/fppd/multiSyncSystems')).json();
  return systems.systems.find((s: any) => s.address === ctl)?.port;
}

test('a player on another port is reached there through /proxy/<ip>:<port>/api', async ({ request }) => {
  ping(ctl, 8080);
  await expect.poll(() => listedPort(request), { timeout: 10_000 }).toBe(8080);

  expect(await reached(`/proxy/${ctl}:8080/api/fpp-tests`)).toBe('controller:8080:/api/fpp-tests');
  // the rules for a bare /api, after the raw-path ones
  expect(await reached(`/proxy/${ctl}:8080/api`)).toMatch(/^controller:8080:\/api/);
  // Without a port, 80, as before: Apache does not look the port up.
  expect(await reached(`/proxy/${ctl}/api/fpp-tests`)).toBe('controller:80:/api/fpp-tests');
  expect(await reached(`/proxy/${ctl}/api`)).toMatch(/^controller:80:\/api/);
  // Only /api/ is open on an address that is not a saved proxy, port or not.
  expect(await reached(`/proxy/${ctl}:8080/fpp-tests`)).toBe('HTTP 404');
});

test('the PHP that calls another player uses the port fppd lists for it', async ({ request }) => {
  ping(ctl, 8080);
  await expect.poll(() => listedPort(request), { timeout: 10_000 }).toBe(8080);
  expect(await reached(`/api/proxy/${ctl}/fpp-tests`)).toBe('controller:8080:/fpp-tests');

  // Back on 80 (a v4 ping, an FPP that predates the field).
  ping(ctl, null);
  await expect.poll(() => listedPort(request), { timeout: 10_000 }).toBe(80);
  expect(await reached(`/api/proxy/${ctl}/fpp-tests`)).toBe('controller:80:/fpp-tests');
});
