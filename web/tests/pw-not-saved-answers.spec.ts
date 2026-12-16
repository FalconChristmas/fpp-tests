import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CONFIG, exists, readFile, writeFile } from './pw-helpers';
import { settingInFile, setSettingInFile } from './settings-file';

// Regression: 5a4cc7e79 (#3268 follow-up).  A change whose config file could
// not be written answered as if it had been saved: a Save said "Effects
// saved", a level said "Saved; route not active", and both were gone at the
// next restart.  A Save that wrote nothing now answers 500 ERROR; a level
// setter answers 200 with its usual fields, "saved": false, and status
// "warning" if the level was set live or "ERROR" if nothing took
// (www/api/controllers/pipewire.php pw_not_saved_response/_warning).
//
// php-fpm runs as root in the run-web.sh container, and root writes any
// file, so these requests go to a PHP server started here as the media
// folder's owner (nobody, if that is root), which a read-only file in a
// read-only folder does stop.  The container has no fpp user, so setpriv,
// which needs no passwd entry.

test.skip(!container, "starts a PHP server inside the run-web.sh container");

const INPUT = `${CONFIG}/pipewire-input-groups.json`, OUTPUT = `${CONFIG}/pipewire-audio-groups.json`;
const SLOTS = `${CONFIG}/pipewire-stream-slots.json`;
const FILES = [INPUT, OUTPUT, SLOTS];
const KEYS = ['MediaBackend', 'AudioBackend'];
const PORT = 8097, PID = '/tmp/fpp-tests-php-server.pid';

let keys: (string | undefined)[] = [];
let saved: (string | null)[] = [];
let dirMode = '';
test.beforeEach(() => {
  keys = KEYS.map(settingInFile);
  for (const k of KEYS) setSettingInFile(k, 'pipewire');
  saved = FILES.map((f) => (exists(f) ? readFile(f) : null));
  dirMode = inPlayer('stat', '-c', '%a', CONFIG).trim();
  writeFile(INPUT, { inputGroups: [{ id: 1, name: 'Stage', enabled: true, channels: 2, outputs: [3],
    routing: { '3': { volume: 80, mute: false } }, members: [] }] });
  writeFile(OUTPUT, { groups: [{ id: 3, name: 'Yard', enabled: true, channels: 2, members: [] }] });
  writeFile(SLOTS, { slots: { '2': 40 } });
  inPlayer('chmod', '666', ...FILES);
  inPlayer('sh', '-c', `u=$(stat -c %u /home/fpp/media); [ "$u" = 0 ] && u=65534; cd /opt/fpp/www/api && ` +
    `setpriv --reuid=$u --regid=$u --clear-groups php -S 127.0.0.1:${PORT} > /tmp/fpp-tests-php-server.log 2>&1 & echo $! > ${PID}`);
  inPlayer('sh', '-c', `for i in $(seq 50); do curl -s -o /dev/null http://127.0.0.1:${PORT}/ && exit 0; sleep 0.1; done; exit 1`);
});
test.afterEach(() => {
  inPlayer('sh', '-c', `kill $(cat ${PID}) 2>/dev/null; rm -f ${PID}`);
  inPlayer('chmod', dirMode, CONFIG);
  FILES.forEach((f, i) => {
    const was = saved[i];
    if (was === null) inPlayer('rm', '-f', f);
    else inPlayer('sh', '-c', `chmod 664 '${f}'; echo '${Buffer.from(was).toString('base64')}' | base64 -d > '${f}'`);
  });
  KEYS.forEach((k, i) => setSettingInFile(k, keys[i]));
});

// What the fpp user's PHP answers to a POST of `body` to the API's `uri`.
function post(uri: string, body: unknown): { status: number; json: any } {
  const out = inPlayer('curl', '-s', '-w', '\n%{http_code}', '-H', 'Content-Type: application/json',
    '--data', JSON.stringify(body), `http://127.0.0.1:${PORT}/index.php?uri=${uri}`);
  const nl = out.trimEnd().lastIndexOf('\n');
  return { status: Number(out.slice(nl + 1)), json: JSON.parse(out.slice(0, nl)) };
}

function readOnly() {
  inPlayer('chmod', '444', ...FILES);
  inPlayer('chmod', '555', CONFIG);
}

const EFFECTS = ['/pipewire/audio/input-groups/effects', { groupId: 1, effects: { eq: { enabled: false, bands: [] } } }] as const;
const ROUTE = ['/pipewire/control/routing/1/3/volume', { volume: 30 }] as const;
const SLOT = ['/pipewire/audio/stream/volume', { slot: 2, volume: 44 }] as const;

test('with the files writable, each answers as it always did', () => {
  expect(post(...EFFECTS)).toEqual({ status: 200, json: { status: 'OK', message: 'Effects saved. Apply to activate.', needsApply: true } });
  // No PipeWire runs here, so the route isn't live: saved for the next Apply.
  expect(post(...ROUTE)).toEqual({ status: 200, json: {
    status: 'OK', inputGroupId: 1, outputGroupId: 3, volume: 30, applied: false, message: 'Saved; route not active (Apply input groups)' } });
  const slot = post(...SLOT);
  expect(slot.status).toBe(200);
  expect(slot.json).toMatchObject({ status: 'OK', slot: 2, volume: 44 });
  expect(slot.json).not.toHaveProperty('saved');
  expect(JSON.parse(readFile(SLOTS)).slots['2']).toBe(44);
});

test('a Save that could not write its file is refused', () => {
  const before = readFile(INPUT);
  readOnly();
  expect(post(...EFFECTS)).toEqual({ status: 500, json: {
    status: 'ERROR', saved: false, message: 'pipewire-input-groups.json could not be saved; see the PHP error log' } });
  expect(readFile(INPUT)).toBe(before);
});

test('a level neither set live nor saved says both, and keeps its usual fields', () => {
  readOnly();
  expect(post(...ROUTE)).toEqual({ status: 200, json: {
    status: 'ERROR', saved: false, inputGroupId: 1, outputGroupId: 3, volume: 30, applied: false,
    message: "Not set live, and pipewire-input-groups.json could not be saved, so it won't survive a restart; see the PHP error log" } });
});

test('a level set live but not saved is a warning, and keeps its usual fields', () => {
  readOnly();
  const r = post(...SLOT);
  expect(r.status).toBe(200);
  expect(r.json).toMatchObject({ status: 'warning', saved: false, slot: 2, volume: 44,
    message: "Set, but pipewire-stream-slots.json could not be saved, so it won't survive a restart; see the PHP error log" });
  expect(JSON.parse(readFile(SLOTS)).slots['2']).toBe(40);
});
