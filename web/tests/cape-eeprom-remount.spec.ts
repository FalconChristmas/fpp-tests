import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// The cape EEPROM readers (signing data, backup) re-bind the kernel's EEPROM
// driver when the recorded EEPROM path has gone, through sudo and the
// new_device file of the bus the path names -- but only when that bus is
// there.  A stand-in bash (sudo's secure_path finds /usr/local/bin first)
// logs what it was asked to run.  The container has no I2C buses, so what
// can be shown here is that a missing bus is left alone; the re-mount itself
// needs a real bus.

test.skip(!container, 'seeds files and a stand-in inside the run-web.sh container');

const MEDIA = '/home/fpp/media';
const LOC = `${MEDIA}/tmp/eeprom_location.txt`;
const BIN = `${MEDIA}/config/cape-eeprom.bin`;
const BASH = '/usr/local/bin/bash';
const MARK = 'fpp-tests-bash-stub';
const LOG = '/tmp/fpp-tests-bash.log';
const HEADER = 'x'.repeat(58) + '000000';

test.beforeEach(() => {
  const real = inPlayer('sh', '-c', `test -e ${BASH} && ! grep -q ${MARK} ${BASH} && echo real || true`).trim();
  if (real === 'real') throw new Error(`${BASH} is a real program in the player; not replacing it`);
  putFile(BASH, `#!/bin/sh\n# ${MARK}\necho "$*" >> ${LOG}\nexit 0\n`);
  inPlayer('sh', '-c', `chmod 755 ${BASH} && : > ${LOG} && chmod 666 ${LOG}; mkdir -p ${MEDIA}/config ${MEDIA}/tmp && rm -f ${BIN} ${LOC} && printf %s '${HEADER}' > ${BIN}`);
});
test.afterEach(() => {
  inPlayer('sh', '-c', `grep -q ${MARK} ${BASH} 2>/dev/null && rm -f ${BASH}; rm -f ${BIN} ${LOC} ${LOG}; true`);
});

test('with no I2C bus to register it on, signing does not re-mount the EEPROM and still signs', async ({ request }) => {
  // Regression: 2693742c3.  The re-mount used to write to i2c-1/new_device
  // (i2c-2 on a Beagle) through sudo whether or not that bus existed, so a
  // cape recorded on i2c1 of a BBB was never re-registered.  It now takes the
  // bus from the recorded path and writes only when its new_device is there.
  // (Before that, 7396108d3 added the re-mount; this test checked the call.)
  const buses = inPlayer('sh', '-c', 'ls -d /sys/bus/i2c/devices/i2c-1/new_device /sys/bus/i2c/devices/i2c-2/new_device 2>/dev/null; true').trim();
  test.skip(buses !== '', `the player has an I2C bus (${buses}); the stand-in would be asked to touch it`);
  inPlayer('sh', '-c', `printf /sys/bus/i2c/devices/1-0050/eeprom > ${LOC}`);
  const r = await request.get('/api/cape/eeprom/signingData/FPP-TESTS-KEY/12345');
  expect(r.ok(), await r.text()).toBe(true);
  expect(inPlayer('cat', LOG)).toBe('');
  // And signing falls back to the virtual EEPROM.
  const body = await r.json();
  expect(Buffer.from(body.eeprom, 'base64').toString()).toBe(HEADER);
});

test('no re-mount is attempted when there is no recorded EEPROM device', async ({ request }) => {
  // The control: the stand-in only sees a call when the recorded path is a
  // missing i2c device.
  const r = await request.get('/api/cape/eeprom/signingData/FPP-TESTS-KEY/12345');
  expect(r.ok(), await r.text()).toBe(true);
  expect(inPlayer('cat', LOG)).not.toContain('new_device');
});
