import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, exists, putFile, readFile } from './settings-file';

// A schedule or an interface that the player could not write is reported as
// not saved, and the saved one is still there whole: both are written to a
// new file that then takes the old one's place.
//
// php-fpm runs as root in the run-web.sh container, and root writes any
// file, so these requests go to a PHP server started here as another user,
// which a read-only folder does stop (as in pw-not-saved-answers.spec.ts).

test.skip(!container, 'starts a PHP server inside the run-web.sh container');

const CONFIG = `${MEDIA}/config`;
const SCHEDULE = `${CONFIG}/schedule.json`, IFACE = `${CONFIG}/interface.eth7`, LEASES = `${CONFIG}/leases.eth7`;
const PORT = 8098, PID = '/tmp/fpp-tests-php-server2.pid';
const entry = (playlist: string) => ({ enabled: 0, playlist, day: 7, startTime: '17:00:00', endTime: '23:00:00',
  repeat: 1, startDate: '2024-01-01', endDate: '2024-12-31', stopType: 0 });
const OLD_SCHEDULE = JSON.stringify([entry('fpp-tests-old')]);
const OLD_IFACE = 'INTERFACE=eth7\nPROTO=dhcp\n';

let scheduleBefore: string | undefined;
let dirMode = '';
test.beforeEach(() => {
  scheduleBefore = exists(SCHEDULE) ? readFile(SCHEDULE) : undefined;
  dirMode = inPlayer('stat', '-c', '%a', CONFIG).trim();
  putFile(SCHEDULE, OLD_SCHEDULE);
  putFile(IFACE, OLD_IFACE);
  inPlayer('sh', '-c', `cd /opt/fpp/www/api && ` +
    `setpriv --reuid=65534 --regid=65534 --clear-groups php -S 127.0.0.1:${PORT} > /tmp/fpp-tests-php-server2.log 2>&1 & echo $! > ${PID}`);
  inPlayer('sh', '-c', `for i in $(seq 50); do curl -s -o /dev/null http://127.0.0.1:${PORT}/ && exit 0; sleep 0.1; done; exit 1`);
});
test.afterEach(() => {
  inPlayer('sh', '-c', `kill $(cat ${PID}) 2>/dev/null; rm -f ${PID} /tmp/fpp-tests-php-server2.log`);
  inPlayer('chmod', dirMode, CONFIG);
  inPlayer('rm', '-rf', IFACE, LEASES);
  if (scheduleBefore === undefined) inPlayer('rm', '-f', SCHEDULE); else putFile(SCHEDULE, scheduleBefore);
});

// What the other user's PHP answers to a POST of `body` to the API's `uri`.
function post(uri: string, body: unknown): { status: number; text: string } {
  const out = inPlayer('curl', '-s', '-w', '\n%{http_code}', '-H', 'Content-Type: application/json',
    '--data', JSON.stringify(body), `http://127.0.0.1:${PORT}/index.php?uri=${uri}`);
  const nl = out.trimEnd().lastIndexOf('\n');
  return { status: Number(out.slice(nl + 1)), text: out.slice(0, nl) };
}
const leftovers = () => inPlayer('sh', '-c', `ls -A ${CONFIG} | grep -E 'schedule.json.|eth7.' || true`).trim();

test('a schedule that could not be written is a 500, and the saved schedule stays', () => {
  inPlayer('chmod', '555', CONFIG);
  const r = post('/schedule', [entry('fpp-tests-new')]);
  expect(r.status, r.text).toBe(500);
  expect(r.text).toContain('Unable to open schedule.json for writing.');
  expect(readFile(SCHEDULE)).toBe(OLD_SCHEDULE);
  // The control: with the folder writable, the same request saves.
  inPlayer('chmod', '777', CONFIG);
  const ok = post('/schedule', [entry('fpp-tests-new')]);
  expect(ok.status, ok.text).toBe(200);
  expect(JSON.parse(readFile(SCHEDULE))[0].playlist).toBe('fpp-tests-new');
  expect(leftovers()).toBe('');
});

test('an interface that could not be written says so, and keeps its settings and its leases', () => {
  const NEW = { INTERFACE: 'eth7', PROTO: 'static', ADDRESS: '192.168.77.1', NETMASK: '255.255.255.0', GATEWAY: '',
    DHCPSERVER: 1, DHCPOFFSET: 100, DHCPPOOLSIZE: 50, Leases: { '192.168.77.20': '02:00:00:00:00:20' } };
  putFile(LEASES, 'fpp-tests old leases\n');
  inPlayer('chmod', '555', CONFIG);
  const r = post('/network/interface/eth7', NEW);
  expect(JSON.parse(r.text)).toEqual({ status: 'Unable to create file for interface' });
  expect(readFile(IFACE)).toBe(OLD_IFACE);
  expect(readFile(LEASES)).toBe('fpp-tests old leases\n');

  // Only the leases cannot be put in place: the answer says which half is saved.
  inPlayer('chmod', '777', CONFIG);
  inPlayer('sh', '-c', `rm -f ${LEASES} && mkdir -p ${LEASES}/in-the-way`);
  const half = post('/network/interface/eth7', NEW);
  expect(JSON.parse(half.text)).toEqual({ status: 'ERROR: the interface settings were saved, but its static leases could not be' });
  expect(readFile(IFACE)).toContain('192.168.77.1');

  // The control: with nothing in the way, both are.
  inPlayer('rm', '-rf', LEASES);
  expect(JSON.parse(post('/network/interface/eth7', NEW).text)).toEqual({ status: 'OK' });
  expect(readFile(LEASES)).toContain('MACAddress=02:00:00:00:00:20\nAddress=192.168.77.20');
  expect(leftovers()).toBe('');
});
