import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { keepingSettings, php, setSettingInFile } from './privacy-helpers';
import { putFile, readFile, SETTINGS } from './settings-file';

// www/common.php's shared helpers -- the settings reader and the setting
// widgets plugins build their pages from, the file-size labels, the www
// file cache and the remote-version check -- run in the player as the pages
// and the API run them.

test.skip(!container, 'runs PHP inside the run-web.sh container');

test.describe('file sizes', () => {
  const SYSLOG = '/var/log/syslog.fpp-tests';
  const MUSIC = '/home/fpp/media/music';
  test.afterEach(() => {
    inPlayer('rm', '-f', SYSLOG, `${MUSIC}/fpp-tests-size-1.mp3`, `${MUSIC}/fpp-tests-size-2.mp3`, `${MUSIC}/fpp-tests-size-3.mp3`);
  });

  test("a system log's size is read as bytes under a kilobyte, and kB above", async ({ request }) => {
    // Regression: 202f211b8.  du's answer kept its newline, which both made
    // PHP warn ("non well formed numeric value") and was counted as a digit:
    // a 500-byte log read "0.49kB".
    // Regression: 6e9668aad.  Sizes read "1.50KB" where every other listing
    // says "kB".  The listing is the Logs tab's, where the system logs are
    // the files sized this way (human_filesize()).
    const size = async (bytes: number) => {
      inPlayer('sh', '-c', `head -c ${bytes} /dev/zero > ${SYSLOG}`);
      const files = (await (await request.get('/api/files/Logs')).json()).files as Array<{ name: string; sizeHuman: string }>;
      return files.find((f) => f.name.endsWith('syslog.fpp-tests'))?.sizeHuman;
    };
    expect(await size(1536)).toBe('1.50kB');
    expect(await size(500)).toBe('500.00B');
  });

  test('a media listing reads its sizes in B, kB and MB', async ({ request }) => {
    // humanFileSize() (48658c5d2), which sizes every other listing.
    inPlayer('sh', '-c', `: > ${MUSIC}/fpp-tests-size-1.mp3; head -c 1536 /dev/zero > ${MUSIC}/fpp-tests-size-2.mp3; head -c 2097152 /dev/zero > ${MUSIC}/fpp-tests-size-3.mp3`);
    const files = (await (await request.get('/api/files/Music')).json()).files as Array<{ name: string; sizeHuman: string }>;
    const sizes = Object.fromEntries(files.filter((f) => f.name.startsWith('fpp-tests-size-')).map((f) => [f.name, f.sizeHuman]));
    expect(sizes).toEqual({ 'fpp-tests-size-1.mp3': '0B', 'fpp-tests-size-2.mp3': '1.50kB', 'fpp-tests-size-3.mp3': '2.00MB' });
  });
});

test('a JSON setting whose value has spaces in it can have a part of it updated', async ({ request }) => {
  // Regression: 3dda9b01a.  ReadSettingFromFile() took a value only up to
  // its first space, so jsonValueUpdate read '{"description":' back, found
  // it no JSON object, and refused every update of the setting.
  await keepingSettings(async () => {
    setSettingInFile('fppTestsJsonSpaces', '{"description": "two words", "count": 1}');
    const r = await request.put('/api/settings/fppTestsJsonSpaces/jsonValueUpdate', { data: '{"count": 2}', headers: { 'Content-Type': 'text/plain' } });
    expect((await r.json()).status).toBe('OK');
    const line = readFile(SETTINGS).split('\n').find((l) => l.startsWith('fppTestsJsonSpaces'))!;
    expect(JSON.parse(line.replace(/^[^=]*=\s*/, '').replace(/^"|"$/g, '').replace(/\\"/g, '"'))).toEqual({ description: 'two words', count: 2 });
  });
});

test.describe('the setting widgets', () => {
  test("a plugin's text setting shows the plugin's value, not FPP's setting of the same name", () => {
    // Regression: a56ac0e5a.  PrintSettingText() and PrintSettingTextSaved()
    // looked in FPP's own settings first, so a plugin setting named like one
    // of FPP's (HostName, say) showed FPP's value in the plugin's page.
    const out = php(`
$settings['HostName'] = 'fpp-value';
$pluginSettings['HostName'] = 'plugin-value';
PrintSettingText('HostName', 0, 0, 32, 32, 'fpp-tests-plugin');
echo "\\n---\\n";
PrintSettingTextSaved('HostName', 0, 0, 32, 32, 'fpp-tests-plugin');
echo "\\n---\\n";
PrintSettingTextSaved('HostName', 0, 0, 32, 32);
`);
    const [text, saved, own] = out.split('\n---\n');
    expect(text).toContain('value="plugin-value"');
    expect(saved).toContain('value="plugin-value"');
    // The control: FPP's own page still shows FPP's value.
    expect(own).toContain('value="fpp-value"');
  });

  test("a setting's change callback is told which setting changed", () => {
    // Also guards 19ae97bdb: the callback gets the setting's name.
    // Regression: 38dd28b51.  The callback was called with no arguments, so
    // one callback shared by several settings could not tell them apart.
    const out = php(`
PrintSettingSelect('Test', 'fppTestsSelect', 0, 0, 'a', array('A' => 'a', 'B' => 'b'), '', 'fppTestsCallback');
PrintSettingTextSaved('fppTestsText', 0, 0, 32, 32, '', '', 'fppTestsCallback');
`);
    expect(out).toContain("fppTestsCallback('fppTestsSelect');");
    expect(out).toContain("fppTestsCallback('fppTestsText');");
  });

  test("a setting's description can name the classes of its label and field columns", () => {
    // Regression: 0c3312104.  PrintSetting() always used the default column
    // classes; labelClass and fieldClass let a setting lay itself out.
    const out = php(`
$settingInfos['fppTestsClassed'] = array('name' => 'fppTestsClassed', 'description' => 'Classed', 'type' => 'text', 'labelClass' => 'col-6 fpp-tests-label', 'fieldClass' => 'col-6 fpp-tests-field');
$settingInfos['fppTestsPlain'] = array('name' => 'fppTestsPlain', 'description' => 'Plain', 'type' => 'text');
PrintSetting('fppTestsClassed');
echo "\\n---\\n";
PrintSetting('fppTestsPlain');
`);
    const [classed, plain] = out.split('\n---\n');
    expect(classed).toContain("class='printSettingLabelCol col-6 fpp-tests-label'");
    expect(classed).toContain("class='printSettingFieldCol col-6 fpp-tests-field'");
    // The control: a setting that names none gets the defaults.
    expect(plain).toContain("class='printSettingLabelCol col-md-4 col-lg-3 col-xxxl-2'");
    expect(plain).toContain("class='printSettingFieldCol col-md'");
  });
});

test('the known FPP systems leave out what is not an FPP', () => {
  // Regression: 03f508fd9 (#946).  The backup and About pages' host lists come
  // from getKnownFPPSystems(), which keeps FPP's own type ids, 1 to 127, of
  // what fppd's MultiSync has seen: a WLED or Falcon controller is no place to
  // back up to or upgrade from.  fppd's answer is the test's, through a stand-in
  // for PHP's http:// stream.
  // Also guards 07a23c353: the function those pages were moved onto.
  const known = JSON.parse(php(`
class FppTestsHttp {
    public $context;
    private $body;
    private $at = 0;
    function stream_open($path, $mode, $options, &$opened) {
        $systems = array();
        foreach (array(array(0, 'none'), array(1, 'first'), array(13, 'pi'), array(127, 'last'), array(128, 'over'), array(251, 'wled')) as $i => $s) {
            $systems[] = array('typeId' => $s[0], 'hostname' => 'fpp-tests-' . $s[1], 'address' => '192.168.0.' . (100 + $i));
        }
        $this->body = json_encode(array('systems' => $systems));
        return true;
    }
    function stream_read($count) { $r = substr($this->body, $this->at, $count); $this->at += strlen($r); return $r; }
    function stream_eof() { return $this->at >= strlen($this->body); }
    function stream_stat() { return array(); }
}
stream_wrapper_unregister('http');
stream_wrapper_register('http', 'FppTestsHttp');
echo json_encode(array_keys(getKnownFPPSystems()));
`).trim().split('\n').pop()!) as string[];
  expect(known.sort()).toEqual([
    '192.168.0.101 - fpp-tests-first',
    '192.168.0.102 - fpp-tests-pi',
    '192.168.0.103 - fpp-tests-last',
  ]);
});

test('an expired cached value is served stale while another request is recalculating it', () => {
  // Regression: fc558ffc4.  A request that found the cache expired waited
  // for the lock of the one recalculating it, then recalculated it again
  // itself: every page asking for, say, the remote version stalled behind a
  // slow lookup.  Now it only tries the lock, and takes the old value while
  // another request holds it.
  const CACHE = '/tmp/cache_fppTestsGrace.cache';
  // Past file_cache()'s default 90s cache time and 10s grace.
  inPlayer('sh', '-c', `rm -f ${CACHE} ${CACHE}_recalc; printf old > ${CACHE}; touch -d '@'$(($(date +%s) - 200)) ${CACHE}`);
  // Another request, mid-recalculation: it holds the lock for 6 seconds.
  inPlayer('sh', '-c', `setsid flock -o ${CACHE}_recalc sleep 6 > /dev/null 2>&1 < /dev/null & sleep 0.5`);
  try {
    const fetch = () => JSON.parse(php(`
$t = microtime(true);
$v = file_cache('fppTestsGrace', function () { return 'new'; });
echo json_encode(array($v, microtime(true) - $t));
`)) as [string, number];
    const [value, seconds] = fetch();
    expect(value, 'it waited for the other request and recalculated').toBe('old');
    expect(seconds).toBeLessThan(2);
    // The control: with nobody else recalculating, it does recalculate.
    inPlayer('sh', '-c', 'pkill -x flock; true');
    expect(fetch()[0]).toBe('new');
  } finally {
    inPlayer('sh', '-c', `pkill -x flock; rm -f ${CACHE} ${CACHE}_recalc; true`);
  }
});

test("the remote version is the head of this build's own branch", () => {
  // Regression: 912dfc6d0.  The lookup ran in a closure that never got the
  // branch, so it asked the remote for every branch's head and took the
  // last one listed.  The checkout here is a scratch clone (no upstream set)
  // whose origin has this build's branch and another that sorts after it.
  const GIT = '/tmp/fpp-tests-gitver';
  const branch = php('echo getFPPBranch();').trim();
  const cache = `/tmp/cache_git_${branch}.cache`;
  // A failed check holds off the next for a minute (see get_remote_git_version()).
  const failed = `/tmp/cache_git_${branch}.failed`;
  inPlayer('sh', '-c', `set -e; rm -rf ${GIT}; mkdir -p ${GIT}; cd ${GIT}
git init -q --bare origin.git
git init -q -b '${branch}' work; cd work
git -c user.name=t -c user.email=t@t commit -q --allow-empty -m one
git push -q ../origin.git HEAD:refs/heads/'${branch}'
git -c user.name=t -c user.email=t@t commit -q --allow-empty -m two
git push -q ../origin.git HEAD:refs/heads/zzz-fpp-tests-other
cd ..; git clone -q -b '${branch}' origin.git clone; cd clone; git branch -q --unset-upstream`);
  const own = inPlayer('git', `--git-dir=${GIT}/origin.git`, 'rev-parse', `refs/heads/${branch}`).trim().slice(0, 9);
  try {
    inPlayer('sh', '-c', `mv -f ${cache} ${cache}.fpp-tests 2>/dev/null; mv -f ${failed} ${failed}.fpp-tests 2>/dev/null; true`);
    const got = php(`
$settings['fppDir'] = '${GIT}/clone';
$settings['UpgradeSource'] = 'fpp-tests.invalid';
echo get_remote_git_version();
`).trim();
    expect(got, 'another branch\'s head').toBe(own);
  } finally {
    inPlayer('sh', '-c', `rm -rf ${GIT} ${cache} ${failed}; mv -f ${cache}.fpp-tests ${cache} 2>/dev/null; mv -f ${failed}.fpp-tests ${failed} 2>/dev/null; true`);
  }
});

test.describe('direct helper calls', () => {
  const DIR = '/tmp/fpp-tests-common-helpers';
  const DRIVER = `${DIR}/driver.php`;

  // Some helpers take inputs the pages never hand them: a caller-chosen OS
  // image name, an empty disk cache, a settings write of an invalid value.
  const DRIVER_SRC = `<?php
chdir('/opt/fpp/www');
\$skipJSsettings = 1;
ob_start();
require 'common.php';
ob_end_clean();
\$D = '${DIR}';

\$out = array();
\$images = array();
foreach (array(
    array('Pi-4-64bit.fppos', array('OSImagePrefix' => 'Pi', 'Is64Bit' => '1')),
    array('Pi-4-32bit.fppos', array('OSImagePrefix' => 'Pi', 'Is64Bit' => '1')),
    array('Pi-4.fppos', array('OSImagePrefix' => 'Pi64', 'Is64Bit' => '1')),
    array('Pi64-4.fppos', array('OSImagePrefix' => 'Pi64', 'Is64Bit' => '1')),
    array('BBB-32bit.fppos', array('OSImagePrefix' => 'BB64', 'Is64Bit' => '1')),
    array('BB64-4.fppos', array('OSImagePrefix' => 'BB64', 'Is64Bit' => '1')),
    array('Other-1.fppos', array('OSImagePrefix' => 'Other', 'Is64Bit' => '0')),
    array('Pi-4.fppos', array('OSImagePrefix' => '', 'Is64Bit' => '0')),
    array('Pi-4.zip', array('OSImagePrefix' => 'Pi', 'Is64Bit' => '0')),
) as \$case) {
    \$images[] = MatchesDeviceOSImage(\$case[0], \$case[1]);
}
\$out['images'] = \$images;

\$cache = 'fpp-tests-helpers-' . getmypid();
\$path = "/tmp/cache_\$cache.cache";
@unlink(\$path);
\$out['cacheFirst'] = file_cache_internal(\$cache, 'fresh-value');
\$out['cacheSecond'] = file_cache_internal(\$cache, 'ignored-value');
file_put_contents(\$path, '');
\$out['cacheEmpty'] = file_cache_internal(\$cache, 'refilled-value');
unlink(\$path);

\$settingsFile = "\$D/settings";
file_put_contents(\$settingsFile, "ExistingKey=old\\n");
\$out['write'] = WriteSettingToFile('ExistingKey', 'new-value');
\$out['written'] = file_get_contents(\$settingsFile);
\$out['badWrite'] = WriteSettingToFile('HostName', "not\\na\\nhost");
\$out['afterBad'] = file_get_contents(\$settingsFile);
\$out['delete'] = DeleteSettingFromFile('ExistingKey');
\$out['deleted'] = file_get_contents(\$settingsFile);
\$out['atomic'] = WriteFileAtomic("\$D/atomic.txt", 'atomic-bytes');
\$out['atomicData'] = file_get_contents("\$D/atomic.txt");

\$out['hostName'] = IsValidSettingValue('HostName', 'good-host');
\$out['badHostName'] = IsValidSettingValue('HostName', 'bad host');
\$out['boolean'] = array(ParseBooleanValue('ON'), ParseBooleanValue('off'), ParseBooleanValue('1'));
\$out['playtime'] = human_playtime(3661);
\$out['download'] = SanitizeDownloadFilename('..\\\\..\\\\etc/passwd');
\$out['domain'] = array(is_valid_domain_name('good.example.com'), is_valid_domain_name('-bad.example.com'));
\$out['within'] = array(PathIsWithin('/a/b', '/a'), PathIsWithin('/ab', '/a'));
\$out['iface'] = network_interface_is_hardware('bad/name');
\$settings['Platform'] = 'MacOS';
\$out['cpu'] = get_cpu_stats_raw();
\$out['humanSize'] = humanFileSize(2048);
\$out['realSize'] = real_filesize("\$D/atomic.txt");
\$out['ids'] = GetFPPUserIds();
\$out['memory'] = get_server_memory_info();
\$out['badUuid'] = isValidSystemUUID('MAC:aa:bb:cc');
\$out['replaced'] = ReplaceIllegalCharacters('a,b:c/d');
\$out['directory'] = array_keys(read_directory_files("\$D/dir"));
echo json_encode(\$out);
`;

  test.beforeAll(() => {
    inPlayer('sh', '-c', `mkdir -p ${DIR}/dir`);
    putFile(`${DIR}/dir/one.txt`, 'one');
    putFile(DRIVER, DRIVER_SRC);
  });
  test.afterAll(() => inPlayer('rm', '-rf', DIR));

  test('the helpers keep their own rules for image names, caches and settings files', () => {
    const out = JSON.parse(inPlayer('php', DRIVER).trim().split('\n').pop()!);

    expect(out.images).toEqual([true, false, false, true, false, true, true, false, false]);
    expect(out.cacheFirst).toBe('fresh-value');
    expect(out.cacheSecond, 'a fresh cache is reused').toBe('fresh-value');
    expect(out.cacheEmpty, 'an empty cache is refilled').toBe('refilled-value');

    expect(out.write).toBe(true);
    expect(out.written).toContain('ExistingKey = "new-value"');
    expect(out.badWrite, 'a line break is not a host name').toBe(false);
    expect(out.afterBad).toBe(out.written);
    expect(out.delete).toBe(true);
    expect(out.deleted).not.toContain('ExistingKey');
    expect(out.atomic).toBe(true);
    expect(out.atomicData).toBe('atomic-bytes');

    expect(out.hostName).toBe(true);
    expect(out.badHostName).toBe(false);
    expect(out.boolean).toEqual([true, false, true]);
    expect(out.playtime).toBe('01h:01m:01s');
    expect(out.download).toBe('passwd');
    expect(out.domain).toEqual([true, false]);
    expect(out.within).toEqual([true, false]);
    expect(out.iface).toBe(false);
    expect(out.cpu).toHaveProperty('mac');
    expect(out.humanSize).toBe('2.00kB');
    expect(out.realSize).toBe('atomic-bytes'.length);
    expect(out.ids.uid).toEqual(expect.any(Number));
    expect(out.memory.total).toBeGreaterThan(0);
    expect(out.badUuid).toBe(false);
    expect(out.replaced).toBe('a-b-c-d');
    expect(out.directory).toContain('one.txt');
  });
});
