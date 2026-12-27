import { test, expect } from './fixtures';
import vm from 'vm';
import { container, inPlayer } from './container';
import { type Fake, phpWithFiles } from './fake-files';
import { setSettingInFile, snapshotSettings } from './settings-file';

// What www/config.php settles before any page or API call runs: where the
// media directory is, the folders the settings file moves, the version the
// scripts see, and the kiosk's links.  (A media_root.txt that cannot be used:
// media-dir-banners.spec.ts.)

test.skip(!container, 'runs config.php inside the run-web.sh container');

const ROOT = '/opt/fpp/www/media_root.txt';
// Runs config.php, then `code`; `code` prints JSON.
const config = (files: Record<string, Fake>, code: string) => JSON.parse(phpWithFiles(files, `
$skipJSsettings = 1;
$_SERVER['REMOTE_ADDR'] = '192.0.2.1';
chdir('/opt/fpp/www');
require '/opt/fpp/www/config.php';
${code}`));

test('without a media_root.txt the media directory is /home/fpp/media, and without that home a temporary one', () => {
  const where = 'echo json_encode(array($fppHome, $mediaDirectory, $settings["mediaDirectory"], $mediaDirectorySource));';
  expect(config({ [ROOT]: null }, where)).toEqual(['/home/fpp', '/home/fpp/media', '/home/fpp/media',
    `There is no ${ROOT}, so the /home/fpp/media default is used`]);
  try {
    expect(config({ [ROOT]: null, '/home/fpp': null }, where)).toEqual(['/tmp/fpp', '/tmp/fpp/fpp', '/tmp/fpp/fpp',
      `There is no ${ROOT} and no /home/fpp, so a temporary folder is used`]);
    expect(inPlayer('sh', '-c', 'test -d /tmp/fpp/fpp && echo made').trim()).toBe('made');
  } finally {
    inPlayer('sh', '-c', 'rm -rf /tmp/fpp');
  }
});
