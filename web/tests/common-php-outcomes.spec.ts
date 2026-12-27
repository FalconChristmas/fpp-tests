import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CONFIG, sh, writeFile } from './plugin-backfill';
import { php } from './privacy-helpers';
import { putFile } from './settings-file';
import { FakeGitHub, clearReleaseCaches } from './standin-http';

// What www/common.php's shared helpers answer in cases an ordinary player
// does not meet: other disks, damaged caches, odd names and addresses.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const COMMITS = '/api/fpp_commits';
const LATEST = '/repos/FalconChristmas/fpp/releases/latest';

// lsblk and findmnt answering for made-up disks, and the real tool for others.
function disks(tool: 'lsblk' | 'findmnt', answers: [string, string][]) {
  const path = `/usr/local/bin/${tool}`;
  writeFile(path, `#!/bin/sh\n# fpp-tests-disks\ncase "$*" in\n${answers.map(([args, out]) =>
    `  '${args}') printf '%s\\n' '${out.replace(/\n/g, "' '")}'; exit 0 ;;`).join('\n')}\nesac\nexec /usr/bin/${tool} "$@"\n`);
  inPlayer('chmod', '755', path);
}
const noDisks = () => sh('for t in lsblk findmnt; do grep -q fpp-tests-disks /usr/local/bin/$t 2>/dev/null && rm -f /usr/local/bin/$t; done; true');

test('FPP can be flashed to a SATA, plain or second eMMC disk, but not to the one it booted from', () => {
  try {
    disks('findmnt', [['-no SOURCE /', '/dev/mmcblk0p2']]);
    disks('lsblk', [
      ['-no PKNAME /dev/mmcblk0p2', 'mmcblk0'],
      ['-dno NAME', 'mmcblk0\nmmcblk8\nmmcblk8boot0\nmmcblk8rpmb\nsdx\nsdy\nzram0\nloop0'],
      ['-dno TRAN /dev/sdx', 'sata'], ['-dno MODEL /dev/sdx', 'fpp-tests-ssd'], ['-dno SIZE /dev/sdx', '119.2G'],
      ['-dno TRAN /dev/sdy', ''], ['-dno MODEL /dev/sdy', ''], ['-dno SIZE /dev/sdy', '10G'],
      ['-dno TRAN /dev/mmcblk8', ''], ['-dno MODEL /dev/mmcblk8', ''], ['-dno SIZE /dev/mmcblk8', '3.6G'],
    ]);
    const got = JSON.parse(php('echo json_encode(GetFlashTargetDevices());')).map((d: any) => [d.name, d.desc]);
    expect(got).toEqual([['mmcblk8', 'eMMC (3.6G)'], ['sdx', 'SATA - fpp-tests-ssd (119.2G)'], ['sdy', 'Disk (10G)']]);
  } finally {
    noDisks();
  }
});

test('the drives offered for backups leave out the ones that are mounted', async ({ request }) => {
  // sdz1 is mounted by lsblk's word; sdz2 only by findmnt's.
  const names = ['sdz1', 'sdz2', 'sdz3', 'nvme8n1p1'];
  const here = names.map((n) => `/dev/${n}`).join(' ');
  try {
    sh(`touch ${here}`);
    disks('findmnt', names.map((n) => [`-n -o TARGET -- /dev/${n}`, n === 'sdz2' ? '/mnt/fpp-tests' : '']));
    disks('lsblk', [
      ...names.map((n): [string, string] => [`-bno SIZE /dev/${n}`, '32212254720']),
      ...names.map((n): [string, string] => [`-nro MOUNTPOINTS /dev/${n}`, n === 'sdz1' ? '/home/fpp/media' : '']),
      ['-dno MODEL /dev/nvme8n1', 'fpp-tests-nvme'], ['-dno VENDOR /dev/nvme8n1', 'fpp-tests'],
      ['-dno MODEL /dev/sdz', 'fpp-tests-stick'], ['-dno VENDOR /dev/sdz', ''],
    ]);
    const r = await request.get('/api/backups/devices');
    expect((await r.json()).filter((d: any) => names.includes(d.name))).toEqual([
      { name: 'nvme8n1p1', size: 30, model: 'fpp-tests-nvme', vendor: 'fpp-tests' },
      { name: 'sdz3', size: 30, model: 'fpp-tests-stick', vendor: '' },
    ]);
  } finally {
    sh(`rm -f ${here}`);
    noDisks();
  }
});

test('a damaged or empty record of frame rates is started again', async ({ request }) => {
  const cache = `${CONFIG}/sequence_fps.cache`;
  const seq = '/home/fpp/media/sequences/fpp-tests-fps.fseq';
  const b = Buffer.alloc(34);
  b.write('PSEQ', 0, 'latin1');
  b.writeUInt16LE(28, 4); b.writeUInt8(1, 7); b.writeUInt16LE(28, 8);
  b.writeUInt32LE(3, 10); b.writeUInt32LE(2, 14); b.writeUInt8(50, 18);
  putFile(seq, b);
  try {
    for (const damaged of ['{"fpp-tests-fps.fseq": {"files', '']) {
      writeFile(cache, damaged);
      const r = await request.get('/api/files/Sequences/fps');
      expect(r.status(), await r.text()).toBe(200);
      expect((await r.json())['fpp-tests-fps.fseq'], `cache was ${JSON.stringify(damaged)}`).toBe(20);
      expect(JSON.parse(inPlayer('cat', cache))['fpp-tests-fps.fseq']).toEqual({ filesize: '34', fps: 20 });
    }
  } finally {
    sh(`rm -f ${cache} ${seq}`);
  }
});

test('a recording of over an hour is listed with its hours', async ({ request }) => {
  const cache = `${CONFIG}/media_durations.cache`;
  const file = (n: string) => `/home/fpp/media/music/${n}`;
  sh(`cp -p ${cache} ${cache}.fpp-tests 2>/dev/null; true`);
  try {
    writeFile(file('fpp-tests-long.mp3'), '12345');
    writeFile(file('fpp-tests-short.mp3'), '12345');
    writeFile(cache, JSON.stringify({ 'fpp-tests-long.mp3': { filesize: 5, duration: 3725 }, 'fpp-tests-short.mp3': { filesize: 5, duration: 125 } }));
    const { files } = await (await request.get('/api/files/Music')).json();
    const time = (n: string) => files.find((f: any) => f.name === n)?.playtimeSeconds;
    expect(time('fpp-tests-long.mp3')).toBe('01h:02m:05s');
    expect(time('fpp-tests-short.mp3')).toBe('02m:05s');
  } finally {
    sh(`rm -f ${file('fpp-tests-long.mp3')} ${file('fpp-tests-short.mp3')} ${cache}; mv ${cache}.fpp-tests ${cache} 2>/dev/null; true`);
  }
});

test('a song asked for by date is sent only when it changed, and a large one just written has no tag to go stale', async ({ request }) => {
  const path = '/home/fpp/media/music/fpp-tests-dated.mp3';
  const url = '/api/file/Music/fpp-tests-dated.mp3?play=1'; // as the file manager plays it
  try {
    sh(`head -c 100 /dev/zero > ${path}; touch -d '2026-01-02 03:04:05 UTC' ${path}`);
    const since = async (d: string) => (await request.get(url, { headers: { 'If-Modified-Since': d } })).status();
    expect(await since('Fri, 02 Jan 2026 03:04:05 GMT')).toBe(304);
    expect(await since('Fri, 02 Jan 2026 03:04:04 GMT')).toBe(200);
    expect(await since('not a date')).toBe(200);
    // Still being written as far as its date can tell: over 4 MB it is sent
    // whole each time, and tagged once its date is past.
    sh(`head -c 5000000 /dev/zero > ${path}; touch -d '+1 hour' ${path}`);
    const fresh = await request.get(url);
    expect(fresh.status()).toBe(200);
    expect(fresh.headers()['etag']).toBeUndefined();
    sh(`touch -d '2026-01-02 03:04:05 UTC' ${path}`);
    const tag = (await request.get(url)).headers()['etag'];
    expect(tag).toBeTruthy();
    expect((await request.get(url, { headers: { 'If-None-Match': tag } })).status()).toBe(304);
  } finally {
    sh(`rm -f ${path}`);
  }
});

test("a setting's automatic backup never says what a password was set to", () => {
  const said = JSON.parse(php(`
$r = array();
foreach (array('passwordVerify', 'osPasswordVerify', 'fppTestsToken', 'HostName', 'fppTestsColour') as $s) {
    $r[$s] = GenerateBackupComment($s, 'hunter2');
}
echo json_encode($r);`));
  expect(said.passwordVerify).toBe('FPP Settings - Setting password was set.');
  expect(said.osPasswordVerify).toBe('FPP Settings - Setting osPassword was set.');
  expect(said.fppTestsToken).toBe('FPP Settings - Setting fppTestsToken was set.');
  // The control: any other setting says its value.
  expect(said.HostName).toMatch(/setting was set to \( hunter2 \)\.$/);
  expect(said.fppTestsColour).toBe('FPP Settings - Setting fppTestsColour was set to (hunter2).');
});

test("the remote version is that of the branch or pull request the player's own follows", () => {
  const GIT = '/tmp/fpp-tests-upstream';
  const branch = php('echo getFPPBranch();').trim();
  const files = [`/tmp/cache_git_${branch}.cache`, `/tmp/cache_git_${branch}.failed`];
  const clear = `rm -f ${files.join(' ')}`;
  try {
    inPlayer('sh', '-c', `set -e; rm -rf ${GIT}; mkdir -p ${GIT}; cd ${GIT}
git init -q --bare fork.git; git init -q -b '${branch}' work; cd work
c() { git -c user.name=t -c user.email=t@t commit -q --allow-empty -m "$1"; }
c one; git push -q ../fork.git HEAD:refs/heads/'${branch}'
c two; git push -q ../fork.git HEAD:refs/heads/theirs
c three; git push -q ../fork.git HEAD:refs/pull/12/head
git remote add fork ${GIT}/fork.git; git config --add remote.fork.fetch '+refs/pull/*/head:refs/remotes/fork/pull/*/head'; git fetch -q fork`);
    const at = (ref: string) => inPlayer('git', `--git-dir=${GIT}/fork.git`, 'rev-parse', ref).trim().slice(0, 9);
    const follows = (ref: string) => {
      inPlayer('sh', '-c', `cd ${GIT}/work; git config branch.'${branch}'.remote fork; git config branch.'${branch}'.merge ${ref}; ${clear}`);
      return php(`$settings['fppDir'] = '${GIT}/work'; $settings['UpgradeSource'] = 'fpp-tests.invalid'; echo get_remote_git_version();`).trim();
    };
    expect(follows('refs/heads/theirs')).toBe(at('refs/heads/theirs'));
    expect(follows('refs/pull/12/head')).toBe(at('refs/pull/12/head'));
  } finally {
    sh(`rm -rf ${GIT}; ${clear}`);
  }
});

test('with the update server down, a newer commit at the upgrade source is still found', async ({ request }) => {
  const branch = php('echo getFPPBranch();').trim();
  const cache = `/tmp/cache_git_${branch}.cache`;
  const gh = new FakeGitHub({ [COMMITS]: { status: 500, body: 'fpp-tests' } });
  const status = async () => {
    clearReleaseCaches();
    return (await request.get('/api/system/updateStatus', { timeout: 60_000 })).json();
  };
  try {
    sh(`set -e; rm -rf /opt/fpp/.git /tmp/cache_local_git_*; git init -q -b fpp-tests /tmp/fpp-tests-git; cd /tmp/fpp-tests-git
      git -c user.name=t -c user.email=t@t commit -q --allow-empty -m one; mv .git /opt/fpp/.git; rm -rf /tmp/fpp-tests-git`);
    const local = inPlayer('git', '--git-dir=/opt/fpp/.git', 'rev-parse', '--short=9', 'HEAD').trim();
    gh.start();
    // What the last look at the upgrade source found, still fresh.
    writeFile(cache, 'abcdef123');
    expect(await status()).toMatchObject({ checked: true, commitUpdateAvailable: true, remoteCommit: 'abcdef123', localCommit: local });
    writeFile(cache, local);
    expect(await status()).toMatchObject({ checked: true, commitUpdateAvailable: false });

    // An answer that lists no branches is no answer: not "up to date".
    gh.routes({ [COMMITS]: { json: { error: 'fpp-tests' } }, [LATEST]: { status: 404, body: '{}' } });
    expect(await status()).toMatchObject({ checked: false, commitUpdateAvailable: false, branchUpgradeAvailable: false });
  } finally {
    gh.stop();
    sh(`rm -rf /opt/fpp/.git /tmp/cache_local_git_* ${cache}`);
  }
});

test('a player whose identity cannot be worked out says so, and asks again next time', () => {
  const DIR = '/tmp/fpp-tests-identity';
  const ask = () => JSON.parse(php(`$fppDir = '${DIR}'; echo json_encode(array(getSystemUUID(), getSystemUUIDSource()));`));
  const files = '/tmp/fpp_uuid /tmp/fpp_uuid_source';
  try {
    sh(`mkdir -p ${DIR}/scripts ${DIR}/kept; for f in ${files}; do mv $f ${DIR}/kept/ 2>/dev/null; done; true`);
    writeFile(`${DIR}/scripts/get_uuid`, '#!/bin/sh\necho "get_uuid: not found"\n');
    sh(`chmod 755 ${DIR}/scripts/get_uuid`);
    expect(ask()).toEqual(['Unknown', 'unknown']);
    expect(sh(`ls ${files} 2>/dev/null; true`).trim(), 'kept as its identity').toBe('');
    writeFile(`${DIR}/scripts/get_uuid`, '#!/bin/sh\n[ "$1" = --source ] && echo machine-id || echo M4-0f0e0d0c-0b0a-4908-8706-050403020100\n');
    expect(ask()).toEqual(['M4-0f0e0d0c-0b0a-4908-8706-050403020100', 'machine-id']);
  } finally {
    sh(`rm -f ${files}; mv ${DIR}/kept/* /tmp/ 2>/dev/null; rm -rf ${DIR}`);
  }
});

test('names and addresses are given in the form the player can use', () => {
  const got = JSON.parse(php(`
$v4 = array('unicast' => array(array('family' => 2)));
echo json_encode(array(
  'hosts' => array_map('fppUrlHost', array('', '192.0.2.7', 'player.local', '2001:db8::7', '[2001:db8::7]', 'fe80::7%eth0')),
  'serial' => array(
    SerialStableName('ttyUSB0', 'serial/by-id/a', 'serial/by-path/b', 'SN1'),
    SerialStableName('ttyUSB0', 'serial/by-id/a', 'serial/by-path/b', ''),
    SerialStableName('ttyUSB0', 'serial/by-id/a', '', ''),
    SerialStableName('ttyS0', '', '', '')),
  'output' => array(
    DefaultOutputInterface(array('eth0', 'wlan0'), array('wlan0' => $v4, 'eth0' => $v4)),
    DefaultOutputInterface(array('eth0', 'wlan0'), array('wlan0' => $v4)),
    DefaultOutputInterface(array('wlan1', 'eth0'), array()),
    DefaultOutputInterface(array(), array())),
  'redirected' => RemotePlayerActionError('192.0.2.7', 'reboot', 302, true),
));`));
  // An IPv6 address needs brackets in a URL.
  expect(got.hosts).toEqual(['', '192.0.2.7', 'player.local', '[2001:db8::7]', '[2001:db8::7]', '[fe80::7%eth0]']);
  // Without a serial number, two adapters of one make share their by-id name.
  expect(got.serial).toEqual(['serial/by-id/a', 'serial/by-path/b', 'serial/by-id/a', 'ttyS0']);
  expect(got.output).toEqual(['eth0', 'wlan0', 'wlan1', '']);
  expect(got.redirected).toBe('ERROR: 192.0.2.7 redirected the reboot request (HTTP 302)\n');
});

test('the backups on a drive are listed oldest first, as the API says, and those on the player newest first', () => {
  const DIR = '/tmp/fpp-tests-backup-order';
  // By date, whatever their names say.
  inPlayer('sh', '-c', `rm -rf ${DIR}; mkdir ${DIR}; cd ${DIR}
    touch -d '2026-03-01' a.json; touch -d '2026-01-01' b.json; touch -d '2026-02-01' c.json`);
  try {
    expect(JSON.parse(php(`echo json_encode(array(array_keys(read_directory_files('${DIR}', false, true)),
      array_keys(read_directory_files('${DIR}', false, true, 'asc'))));`))).toEqual([
      ['b.json', 'c.json', 'a.json'], ['a.json', 'c.json', 'b.json']]);
  } finally {
    inPlayer('rm', '-rf', DIR);
  }
});
