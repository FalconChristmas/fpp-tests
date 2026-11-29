import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php, writeFile } from './privacy-helpers';

// config/userpackages.json as packages.inc.php reads and writes it.  The file
// says which system packages FPP installed and who asked for each, and fppinit
// replays it after an OS upgrade to put them back, so an older player's file
// (a bare list of names), a hand edit or a stale temp file must not lose a
// package or let a bad name through.  configDirectory and the log directory
// point at a scratch directory, so the player's own manifest is untouched and
// nothing reaches apt.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const CONFIG = '/tmp/fpp-tests-userpackages';
const MANIFEST = `${CONFIG}/userpackages.json`;

function packagesPhp(code: string, config = CONFIG): any {
  const out = php(`
require_once '/opt/fpp/www/common/packages.inc.php';
$settings['configDirectory'] = '${config}';
$logDirectory = '${CONFIG}/logs';
${code}
`);
  return JSON.parse(out.trim().split('\n').pop()!);
}

const manifest = () => JSON.parse(inPlayer('cat', MANIFEST));

test.beforeEach(() => inPlayer('mkdir', '-p', `${CONFIG}/logs`));
test.afterEach(() => inPlayer('rm', '-rf', CONFIG));

test('an older player\'s list of names is read as the user\'s, and rewritten in object form', () => {
  writeFile(MANIFEST, JSON.stringify(['vlc', 'Bad Name', 'vlc', 'libsigc++-2.0-dev', '-option', 42, 'zip:armhf']));
  const out = packagesPhp(`
$loaded = LoadUserPackages();
$claimed = PackagesClaimedBy('user');
// A plugin installed after the upgrade claims one of them too.
AddPackageRequester('vlc', 'fpp-plugin-Video');
echo json_encode(array('loaded' => $loaded, 'claimed' => $claimed, 'vlc' => GetPackageRequesters('vlc')));
`);
  expect(out.loaded).toEqual({ vlc: ['user'], 'libsigc++-2.0-dev': ['user'], 'zip:armhf': ['user'] });
  expect(out.claimed).toEqual(['vlc', 'libsigc++-2.0-dev', 'zip:armhf']);
  expect(out.vlc).toEqual(['user', 'fpp-plugin-Video']);
  expect(manifest()).toEqual([
    { package: 'vlc', requestedBy: ['user', 'fpp-plugin-Video'] },
    { package: 'libsigc++-2.0-dev', requestedBy: ['user'] },
    { package: 'zip:armhf', requestedBy: ['user'] },
  ]);
});

test('hand-edited entries keep only valid names and requesters, and an unreadable file is empty', () => {
  writeFile(MANIFEST, JSON.stringify([
    { package: 'git', requestedBy: ['user', 'fpp-plugin-A', 'bad requester', 7], via: ['curl', 'Not Valid'], preinstalled: true },
    { package: 'curl', requestedBy: ['fpp-plugin-A'] },
    { package: 'orphan', requestedBy: ['; rm -rf /'] },
    { package: 'noreqs' },
    { package: '../etc', requestedBy: ['user'] },
    'legacy-name',
  ]));
  const out = packagesPhp(`
$map = LoadUserPackages();
echo json_encode(array('map' => $map, 'via' => PackageVia('git'), 'pre' => array(PackageWasPreinstalled('git'), PackageWasPreinstalled('curl'))));
`);
  expect(out.map).toEqual({ git: ['user', 'fpp-plugin-A'], curl: ['fpp-plugin-A'], 'legacy-name': ['user'] });
  expect(out.via).toEqual(['curl']);
  expect(out.pre).toEqual([true, false]);

  for (const text of ['not json', '"vlc"', '']) {
    writeFile(MANIFEST, text);
    expect(packagesPhp('echo json_encode(LoadUserPackages());')).toEqual([]);
  }
});

test('a package nothing requests any more is dropped when the manifest is saved', () => {
  const out = packagesPhp(`
SetPackageVia('libfoo', 'vlc');
SetPackageVia('libbar', 'gone');
SaveUserPackages(array('vlc' => array('user', '', 'user'), 'libfoo' => array('user'), 'libbar' => array('user'), 'unused' => array('')));
echo json_encode(LoadUserPackages());
`);
  expect(out).toEqual({ vlc: ['user'], libfoo: ['user'], libbar: ['user'] });
  expect(manifest()).toEqual([
    { package: 'vlc', requestedBy: ['user'] },
    { package: 'libfoo', requestedBy: ['user'], via: ['vlc'] },
    { package: 'libbar', requestedBy: ['user'] },
  ]);
});

test('a temp file left in the way does not stop the manifest being saved', () => {
  // A directory where userpackages.json.tmp goes: the temp write fails, and
  // the save falls back to writing the manifest itself.
  inPlayer('mkdir', '-p', `${MANIFEST}.tmp/stuck`);
  packagesPhp(`AddPackageRequester('vlc', 'user'); echo json_encode(true);`);
  expect(manifest()).toEqual([{ package: 'vlc', requestedBy: ['user'] }]);
});

test('the manifest lock runs the update even when it cannot be taken, and nests', () => {
  const out = packagesPhp(`
$ran = array();
WithUserPackagesLock(function () use (&$ran) {
  $ran[] = 'outer';
  WithUserPackagesLock(function () use (&$ran) { $ran[] = 'inner'; });
});
echo json_encode($ran);
`);
  expect(out).toEqual(['outer', 'inner']);

  // No config directory to put the lock file in: unlocked, and the log says so.
  const unlocked = packagesPhp(`
$ran = WithUserPackagesLock(function () { return 'ran'; });
echo json_encode($ran);
`, `${CONFIG}/missing`);
  expect(unlocked).toBe('ran');
  expect(inPlayer('cat', `${CONFIG}/logs/fpp_plugin_manager.log`)).toContain(`Warning: could not lock ${CONFIG}/missing/userpackages.json.lock; continuing unlocked.`);
});
