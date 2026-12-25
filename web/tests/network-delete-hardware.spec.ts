import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { cleanupPipeWire, fakeWifiAdapters } from './pw-helpers';
import { MEDIA, exists, readFile } from './settings-file';

// DELETE /api/network/interface/<if> refuses an adapter that is plugged in:
// with its config gone it would come up with no address, and a player reached
// over it could not be put right from the UI.  (Absent, and in use by the
// request: network-interface-names.spec.ts.)  The player's own interface is
// not hardware, so php-fpm is given an adapter (fakeWifiAdapters()).

test.skip(!container, 'writes a saved interface config inside the run-web.sh container');

const NAME = 'wlan8', CONFIG = `${MEDIA}/config/interface.${NAME}`, LEASES = `${MEDIA}/config/leases.${NAME}`;
const SAVED = `INTERFACE="${NAME}"\nPROTO="dhcp"\nSSID="fpp-tests-home"\n`;

test.beforeEach(() => {
  inPlayer('sh', '-c', `printf '%s' "$1" > ${CONFIG} && printf '[DHCPServerStaticLease]\\n' > ${LEASES}`, 'sh', SAVED);
});
test.afterEach(() => {
  cleanupPipeWire();
  inPlayer('rm', '-f', CONFIG, LEASES);
});

test('the config of an adapter that is plugged in is kept, and can be deleted once it is not', async ({ request }) => {
  fakeWifiAdapters([NAME]);
  let r = await request.delete(`/api/network/interface/${NAME}`);
  expect(r.status(), await r.text()).toBe(409);
  expect((await r.json()).status).toContain(`${NAME} is a hardware interface that is present on this system.`);
  expect(readFile(CONFIG)).toBe(SAVED);
  expect(exists(LEASES)).toBe(true);

  cleanupPipeWire(); // unplugged
  r = await request.delete(`/api/network/interface/${NAME}`);
  expect(r.status(), await r.text()).toBe(200);
  expect(exists(CONFIG) || exists(LEASES)).toBe(false);
});
