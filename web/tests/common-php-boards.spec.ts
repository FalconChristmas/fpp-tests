import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { type Fake, phpWithFiles } from './fake-files';
import { php } from './privacy-helpers';
import { putFile } from './settings-file';

// What www/common.php's shared helpers answer on a computer this container is
// not, or at a time it is not: another board or release, days after it was
// started, with fppd playing on another sound card.  The files they read are
// made up (fake-files.ts).

test.skip(!container, 'runs FPP\'s PHP inside the run-web.sh container');

const load = (files: Record<string, Fake>, code: string) => phpWithFiles(files, `
$skipJSsettings = 1;
$_SERVER['REMOTE_ADDR'] = '192.0.2.1'; $_SERVER['PHP_SELF'] = '/fpp-tests.php'; $_SERVER['REQUEST_URI'] = '/fpp-tests.php';
chdir('/opt/fpp/www');
require_once '/opt/fpp/www/config.php';
${code}`);

test('the time since the player was started is sent in the form MultiSync reads', () => {
  const up = (seconds: number) => load({ '/proc/uptime': `${seconds}.42 1000.00\n` }, 'echo get_server_uptime(true);');
  // multisync.php: /(\\d+)\\s+days?\\s+(\\d+):(\\d+)/ or /^(\\d+):(\\d+)$/
  expect(up(2 * 86400 + 7 * 3600 + 33 * 60 + 5)).toBe('2 days 7:33');
  expect(up(7 * 3600 + 3 * 60)).toBe('7:3');
});

test('the upgrade page names a release by its number and any other branch by its name', () => {
  const VERSION = '/opt/fpp/www/fppversion.php';
  const own = inPlayer('cat', VERSION);
  const shown = (branch: string) => load({ [VERSION]: own.replace(/(function getFPPBranch\(\) \{\s*return )"[^"]*"/, `$1"${branch}"`) },
    'echo getFPPBranch(), " = ", getFPPVersionDisplay();');
  const major = /function getFPPMajorVersion\(\) \{\s*return "(\d+)"/.exec(own)![1];
  expect(shown('master')).toBe(`master = FPP ${major}.x`);
  expect(shown('v9.3')).toBe('v9.3 = FPP 9.3');
  expect(shown('fpp-tests')).toBe(`fpp-tests = FPP ${major}.x (fpp-tests)`);
});

test('the sound card in use is the one fppd fell back to, until another is chosen', () => {
  const FILE = '/run/fppd/audio-output.json';
  const card = (file: string | null, stored: string) => load({ [FILE]: file }, `echo EffectiveAudioOutput('${stored}');`);
  const fellBack = JSON.stringify({ selected: 'fpp-tests-usb', effective: 'fpp-tests-onboard' });
  expect(card(fellBack, 'fpp-tests-usb')).toBe('fpp-tests-onboard');
  expect(card(fellBack, 'fpp-tests-other'), 'chosen since').toBe('fpp-tests-other');
  expect(card(null, 'fpp-tests-usb')).toBe('fpp-tests-usb');
  expect(card('{"selected": "fpp-tests-usb", "effective": ""}', 'fpp-tests-usb')).toBe('fpp-tests-usb');
});

test('a header pin is shown with its GPIO number on a Pi only', () => {
  const label = (platform: string) => php(`$settings['Platform'] = '${platform}';
echo json_encode(array(GPIOPinLabel('P1-11', 0, 17), GPIOPinLabel('P1-11', null, null), GPIOPinLabel('fpp-tests-1', 1, 2)));`);
  expect(JSON.parse(label('Raspberry Pi'))).toEqual(['P1-11 (GPIO 0/17)', 'P1-11', 'fpp-tests-1']);
  expect(JSON.parse(label('BeagleBone 64'))).toEqual(['P1-11', 'P1-11', 'fpp-tests-1']);
});

test('a PocketBeagle 2 shows the serial number from its EEPROM', () => {
  const DD = '/usr/local/bin/dd';
  putFile(DD, `#!/bin/sh\ncase "$*" in *i2c/devices/0-0050/eeprom*) echo FPPTESTS0001; exit 0 ;; esac\nexec /usr/bin/dd "$@"\n`);
  inPlayer('chmod', '755', DD);
  try {
    const serial = (model: string) => {
      const html = load({ '/etc/fpp/platform': 'BeagleBone 64', '/proc/device-tree/model': model, '/etc/fpp/container': null },
        `unset($skipJSsettings); $_SERVER['SERVER_ADDR'] = '127.0.0.1'; $_SERVER['HTTP_HOST'] = 'localhost'; include '/opt/fpp/www/about.php';`);
      expect(html).toContain('</html>');
      return /Serial Number:<\/span>\s*<span[^>]*>([^<]*)</.exec(html)?.[1];
    };
    expect(serial('BeagleBoard.org PocketBeagle2')).toBe('FPPTESTS0001');
    expect(serial('fpp-tests'), 'another board').toBeUndefined();
  } finally {
    inPlayer('rm', '-f', DD);
  }
});

test('a setting that cannot be removed from the settings file is reported and stays', () => {
  const got = JSON.parse(load({}, `
$settings['fppTestsKept'] = 'kept';
$settingsFile = '/proc/fpp-tests/settings';
$r = array(DeleteSettingFromFile('fppTestsKept'), $settings['fppTestsKept'] ?? null);
$settingsFile = '/tmp/fpp-tests-delete-setting';
file_put_contents($settingsFile, "fppTestsKept = \\"kept\\"\\nfppTestsList = \\"[\\"a\\",\\"b\\"]\\"\\nfppTestsMap = {\\"a\\": 1}\\n");
$r[] = DeleteSettingFromFile('fppTestsKept');
$r[] = $settings['fppTestsKept'] ?? null;
$r[] = file_get_contents($settingsFile);
unlink($settingsFile);
echo json_encode($r);`));
  // The control: from a file that can be written it goes, and the others stay as they were.
  expect(got).toEqual([false, 'kept', true, null, 'fppTestsList = "["a","b"]"\nfppTestsMap = {"a": 1}\n']);
});

test('the theme chosen in the settings is applied from the default media directory too', () => {
  const theme = (files: Record<string, Fake>) =>
    /var override = ("[^"]*");/.exec(phpWithFiles(files, `require '/opt/fpp/www/common/htmlMeta.inc';`))?.[1];
  const ROOT = '/opt/fpp/www/common/../media_root.txt';
  const SETTINGS = '/home/fpp/media/settings';
  expect(theme({ [ROOT]: null, [SETTINGS]: 'HostName = "x"\nthemeOverride = "dark"\n' })).toBe('"dark"');
  expect(theme({ [ROOT]: null, [SETTINGS]: 'HostName = "x"\n' })).toBe('""');
});
