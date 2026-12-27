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

test('folders and files moved by the settings file are used, and the old modes are read as Player', () => {
  const moved = ['music', 'sequence', 'playlist', 'video', 'effect', 'script', 'event', 'log', 'upload', 'plugin'];
  const lines = moved.map((d) => `${d}Directory = "/fpp-tests/${d}"`);
  const read = (extra: string[]) => config({ [ROOT]: null, '/home/fpp/media/settings': [...lines, ...extra, ''].join('\n') },
    `echo json_encode(array('mode' => $settings['fppMode'], 'sync' => $settings['MultiSyncEnabled'] ?? '', 'volume' => $volume,
      'schedule' => $scheduleFile, 'universes' => $universeFile, 'processors' => $settings['outputProcessorsFile'], 'user' => $settings['emailguser'],
      'dirs' => array_map(function ($d) use ($settings) { return preg_replace('#/+$#', '', GetDirSetting($d)); },
        array('Music', 'Sequences', 'Playlists', 'Videos', 'Effects', 'Scripts', 'Logs', 'Uploads', 'Plugins')),
      'event' => rtrim($settings['eventDirectory'], '/')));`);
  const master = read(['fppMode = "master"', 'volume = "42"', 'scheduleFile = "/fpp-tests/schedule"', 'universeFile = "/fpp-tests/universes"',
    'outputProcessorsFile = "/fpp-tests/processors"', 'emailguser = "fpp-tests"']);
  expect(master).toEqual({
    mode: 'player', sync: '1', volume: '42', schedule: '/fpp-tests/schedule', universes: '/fpp-tests/universes',
    processors: '/fpp-tests/processors', user: 'fpp-tests', event: '/fpp-tests/event',
    dirs: ['music', 'sequence', 'playlist', 'video', 'effect', 'script', 'log', 'upload', 'plugin'].map((d) => `/fpp-tests/${d}`),
  });
  // A bridge does not send sync; a remote stays one.
  expect(read(['fppMode = "bridge"'])).toMatchObject({ mode: 'player', sync: expect.not.stringMatching('1') });
  expect(read(['fppMode = "remote"'])).toMatchObject({ mode: 'remote' });
});
