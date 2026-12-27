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
      'docs' => GetDirSetting('Docs'),
      'event' => rtrim($settings['eventDirectory'], '/')));`);
  const master = read(['fppMode = "master"', 'volume = "42"', 'scheduleFile = "/fpp-tests/schedule"', 'universeFile = "/fpp-tests/universes"',
    'outputProcessorsFile = "/fpp-tests/processors"', 'emailguser = "fpp-tests"']);
  expect(master).toEqual({
    mode: 'player', sync: '1', volume: '42', schedule: '/fpp-tests/schedule', universes: '/fpp-tests/universes',
    processors: '/fpp-tests/processors', user: 'fpp-tests', event: '/fpp-tests/event', docs: '/opt/fpp/docs',
    dirs: ['music', 'sequence', 'playlist', 'video', 'effect', 'script', 'log', 'upload', 'plugin'].map((d) => `/fpp-tests/${d}`),
  });
  // A bridge does not send sync; a remote stays one.
  expect(read(['fppMode = "bridge"'])).toMatchObject({ mode: 'player', sync: expect.not.stringMatching('1') });
  expect(read(['fppMode = "remote"'])).toMatchObject({ mode: 'remote' });
});

test('the pages scripts get a version from a point release, and from a tree that does not know its own', () => {
  const VERSION = '/opt/fpp/www/fppversion.php';
  const page = (files: Record<string, Fake>, more = '') => phpWithFiles(files, `
$_SERVER['REMOTE_ADDR'] = '192.0.2.1'; $_SERVER['PHP_SELF'] = '/fpp-tests.php'; $_SERVER['REQUEST_URI'] = '/fpp-tests.php';
chdir('/opt/fpp/www');
require '/opt/fpp/www/config.php';
${more}`, ['-d', 'short_open_tag=1']);
  const run = (html: string) => {
    const context: any = {};
    for (const [, js] of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) vm.runInNewContext(js, context);
    return context;
  };
  const point = inPlayer('cat', VERSION).replace(/(function getFPPPatchVersion\(\) \{\s*return )""/, '$1"3"');
  expect(run(page({ [VERSION]: point })).FPP_PATCH_VERSION).toBe(3);
  expect(run(page({}))).toMatchObject({ FPP_PATCH_VERSION: 0, pageName: 'fpp-tests' });

  const unknown = run(page({ [VERSION]: null }, 'writeFPPVersionJavascriptFunctions(); echo "<script>triplet = ", json_encode(getFPPVersionTriplet()), ";</script>";'));
  // Above every release, so nothing is held back for being too old.
  expect(unknown).toMatchObject({ FPP_FULL_VERSION: 'Unknown', FPP_VERSION: '99.999', FPP_VERSION_FLOAT: 99.999, FPP_MAJOR_VERSION: 99, triplet: '99.999' });
  expect([unknown.getFPPVersion(), unknown.getFPPBranch(), unknown.getFPPVersionTriplet(), unknown.getFPPPatchVersion()]).toEqual(['Unknown', 'Unknown', '99.999', '']);
});

test("the player's own screen in kiosk mode has no links out of FPP; other browsers keep them", () => {
  const restore = snapshotSettings();
  const donate = (from: string) => {
    const html = inPlayer('curl', '-s', '--max-time', '30', from);
    expect(html).toContain('</html>');
    const link = /<a class="([^"]*)"\s+href="https:\/\/www\.paypal\.com/.exec(html);
    return link?.[1];
  };
  try {
    const address = inPlayer('hostname', '-i').trim().split(/\s+/)[0];
    setSettingInFile('Kiosk', '1');
    expect(donate('http://127.0.0.1/index.php')).toBe('hiddenExternalLink');
    expect(donate(`http://${address}/index.php`), 'another computer').toBe('dropdown-item');
    setSettingInFile('Kiosk', '0');
    expect(donate('http://127.0.0.1/index.php')).toBe('dropdown-item');
  } finally {
    restore();
  }
});

test("a script's address changes when the script does, and other addresses are left alone", () => {
  const got = config({}, `echo json_encode(array_map('VersionedAssetURL', array('js/fpp.js', '/js/fpp.js',
    'js/fpp.js?x=1', 'https://example.com/a.js', '//example.com/a.js', 'js/fpp-tests-none.js', '')));`);
  const at = inPlayer('stat', '-c', '%Y', '/opt/fpp/www/js/fpp.js').trim();
  expect(got).toEqual([`js/fpp.js?ref=${at}`, `/js/fpp.js?ref=${at}`, 'js/fpp.js?x=1', 'https://example.com/a.js', '//example.com/a.js', 'js/fpp-tests-none.js', '']);
});
