import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { exists, putFile, readFile } from './settings-file';

// The Cape Info page's EEPROM upgrade from one of FPP's own images
// (www/upgradeCapeFirmware.php, a file under /opt/fpp/capes): only a file that
// really is there, and what goes with it.  A new virtual EEPROM starts from
// its own pixel string defaults, so the old string configs are taken away.

test.skip(!container, 'seeds files inside the run-web.sh container');

const CONFIG = '/home/fpp/media/config';
const BIN = `${CONFIG}/cape-eeprom.bin`;
const STRINGS = [`${CONFIG}/co-bbbStrings.json`, `${CONFIG}/co-pixelStrings.json`];
const FLASH = '/opt/fpp/scripts/upgradeCapeFirmware', CALLS = '/tmp/fpp-tests-ucf-calls';
const LINK = '/opt/fpp/capes/pi/fpp-tests-link-eeprom.bin', OWN = '/opt/fpp/capes/pi/fpp-tests-own-eeprom.bin';
const FILES = [BIN, ...STRINGS];

let kept: (string | null)[] = [];
let reboot: string;
test.beforeEach(async ({ request }) => {
  kept = FILES.map((f) => (exists(f) ? readFile(f) : null));
  reboot = String((await (await request.get('/api/settings/rebootFlag')).json()).value ?? '');
  for (const f of FILES) putFile(f, `fpp-tests ${f}`);
  // The flash itself is scenarios/test_cape_identity.py's.
  inPlayer('sh', '-c', `mv ${FLASH} ${FLASH}.fpp-tests && rm -f ${CALLS} && printf '%s\\n' '#!/bin/sh' 'echo "$*" >> ${CALLS}' > ${FLASH} && chmod 755 ${FLASH}` +
    ` && mkdir -p /opt/fpp/capes/pi && echo own > ${OWN}`);
});
test.afterEach(async ({ request }) => {
  inPlayer('sh', '-c', `mv -f ${FLASH}.fpp-tests ${FLASH}; rm -f ${CALLS} ${LINK} ${OWN}`);
  FILES.forEach((f, i) => { const k = kept[i]; if (k === null) inPlayer('rm', '-f', f); else putFile(f, k); });
  await request.put('/api/settings/rebootFlag', { data: reboot });
});

const upgrade = async (request: APIRequestContext, file: string, more = '') =>
  (await request.get(`/upgradeCapeFirmware.php?filename=${encodeURIComponent(file)}${more}`, { timeout: 60_000 })).text();
const flashed = () => inPlayer('sh', '-c', `cat ${CALLS} 2>/dev/null || true`).trim();

test("one of FPP's images is flashed as asked, and the old cape's string configs go with it", async ({ request }) => {
  await upgrade(request, OWN);
  expect(flashed()).toBe(OWN);
  expect(STRINGS.map(exists)).toEqual([false, false]);

  await upgrade(request, OWN, '&force=true');
  expect(flashed().split('\n')[1]).toBe(`force ${OWN}`);
  const r = await request.post('/upgradeCapeFirmware.php', { form: { filename: OWN, resetDefaults: 'true' } });
  expect(r.ok()).toBe(true);
  expect(flashed().split('\n')[2]).toBe(`resetDefaults ${OWN}`);
});

test('a link out of the capes folder is refused, and the string configs stay', async ({ request }) => {
  inPlayer('ln', '-sfn', '/etc/hostname', LINK);
  expect(await upgrade(request, LINK)).toContain('Invalid cape file path');
  expect(flashed()).toBe('');
  expect(STRINGS.map(exists)).toEqual([true, true]);
});

test('an image that is not there does not cost the player its string configs', async ({ request }) => {
  test.fail(true, 'the string configs are deleted before anything checks that the image exists (FUTURE.md)');
  await upgrade(request, '/opt/fpp/capes/pi/fpp-tests-not-there-eeprom.bin');
  expect(STRINGS.map(exists)).toEqual([true, true]);
});
