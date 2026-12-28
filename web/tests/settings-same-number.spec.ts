import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php } from './privacy-helpers';
import { MEDIA, putFile, readFile, settingInFile, snapshotSettings } from './settings-file';

// A setting changed to a value that is the same number written another way
// ("0123456" to "123456", "1e3" to "1000") is saved like any other.
//
// Regression: 92b86e956 (fpp#3358).  WriteSettingToFile() writes only a value
// that changed, and compared the two with !=, which compares two number-like
// texts as numbers: nothing was written, and the answer was still "OK".  A
// password changed that way kept its old value in the file.

test.skip(!container, 'reads the settings file inside the run-web.sh container');

const TEXT = { 'Content-Type': 'text/plain' };
const PLUGIN = 'fpp-tests-samenumber';
const PLUGIN_FILE = `${MEDIA}/config/plugin.${PLUGIN}`;

let restore: () => void;
test.beforeEach(() => { restore = snapshotSettings(); });
test.afterEach(() => {
  restore();
  inPlayer('rm', '-f', PLUGIN_FILE);
});

for (const [name, from, to] of [
  ['fppTestsText', 'abc', 'abd'], // the control
  ['fppTestsText', '0123456', '123456'],
  ['fppTestsText', '1e3', '1000'],
  ['MQTTPassword', '0123456', '123456'],
]) {
  test(`${name} changed from ${from} to ${to} is saved`, async ({ request }) => {
    for (const v of [from, to]) {
      const r = await request.put(`/api/settings/${name}?skipBackup=1`, { data: v, headers: TEXT });
      expect(r.status()).toBe(200);
      expect((await r.json()).status).toBe('OK');
      expect(settingInFile(name)).toBe(v);
    }
  });
}

test("a plugin's setting changed from 007 to 7 is saved", async ({ request }) => {
  for (const v of ['007', '7']) {
    const r = await request.put(`/api/plugin/${PLUGIN}/settings/Code`, { data: v, headers: TEXT });
    expect(r.status()).toBe(200);
    expect(readFile(PLUGIN_FILE)).toBe(`Code = "${v}"\n`);
  }
});

// Regression: bbf014fc8 (fpp#3452).  As text, PHP's false is empty: over a
// stored 0 or 1 an empty value was written.
for (const [stored, value, saved] of [['0', 'false', '0'], ['1', 'false', '0'], ['1', 'true', '1'], ['0', 'true', '1']]) {
  test(`${value} from a plugin's PHP over a stored ${stored} is saved as ${saved}`, () => {
    putFile(PLUGIN_FILE, `Enabled = "${stored}"\n`);
    expect(php(`echo var_export(WriteSettingToFile('Enabled', ${value}, '${PLUGIN}'), true);`)).toBe('true');
    expect(readFile(PLUGIN_FILE)).toBe(`Enabled = "${saved}"\n`);
  });
}
