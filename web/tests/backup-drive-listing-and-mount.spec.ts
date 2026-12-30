import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { BACKUPS, putFile } from './settings-file';
import { keepingSettings, setSettingInFile } from './privacy-helpers';
import { mountCalls, removeStandIns, standInMounts } from './fake-mounts';

// The backup drive as the backup API mounts and lists it: with the options
// each file system needs, with the reason when mount fails, and with the
// player's own backups still there to restore from while the drive is in use
// elsewhere.  The drives are stand-ins (fake-mounts.ts).

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const MARK = 'fpp-tests-mount-stub'; // removeStandIns() takes away mount by it
const API = '/api/backups/configuration';
const LOCAL = 'FPP_all-backup_v8_20261001120000.json';
const DRIVE = '/tmp/fpp-tests-listing-drive';

// mount answers with `code`, putting what the drive holds where it is mounted;
// file(1) says the drive has `fsType` on it.
function standInDrive(fsType: string, code = 0) {
  standInMounts([]);
  if (inPlayer('sh', '-c', 'test -e /usr/local/bin/file && echo there || true').trim()) throw new Error('/usr/local/bin/file is already there');
  putFile('/usr/local/bin/mount', `#!/bin/sh
# ${MARK}
echo "mount $*" >> /tmp/fpp-tests-mount-calls.log
for a in "$@"; do mp="$a"; done
[ ${code} = 0 ] && [ -d ${DRIVE} ] && cp -a ${DRIVE}/. "$mp"/
exit ${code}
`);
  putFile('/usr/local/bin/file', `#!/bin/sh\necho '${fsType}'\n`);
  inPlayer('chmod', '755', '/usr/local/bin/mount', '/usr/local/bin/file');
}

test.beforeEach(() => { inPlayer('mkdir', '-p', BACKUPS); });

test.afterEach(() => {
  removeStandIns();
  inPlayer('sh', '-c', `rm -rf /usr/local/bin/file ${DRIVE} ${BACKUPS}/${LOCAL} /home/fpp/media/backups/fpp-tests-show; ` +
    'rm -rf /mnt/tmp/Automatic_Backups; rmdir /mnt/fpp-tests-mnt /mnt/tmp 2>/dev/null; true');
});

function localBackup() {
  putFile(`${BACKUPS}/${LOCAL}`, JSON.stringify({ fpp_backup_version: '8.0', backup_comment: 'fpp-tests on the card', backup_taken: 1790000000 }));
}
const text = async (request: APIRequestContext, url: string) => (await (await request.get(url)).text()).replace(/<[^>]+>/g, '');

test("the player's backups are listed when the backup drive holds none (the control)", async ({ request }) => {
  await keepingSettings(async () => {
    localBackup();
    standInDrive('Linux rev 1.0 ext4 filesystem data');
    setSettingInFile('jsonConfigBackupUSBLocation', 'sdz8');
    expect(await text(request, `${API}/list`)).toContain(`"backup_filename":"${LOCAL}"`);
  });
});

test("the player's backups are listed while the backup drive is mounted elsewhere", async ({ request }) => {
  // Regression: 5c7654573, with the three below that have the drive elsewhere.  Its refusal came
  // back as a string and was used as if it were the list.
  await keepingSettings(async () => {
    localBackup();
    standInMounts(['/dev/sdz8 /media/fpp-tests-elsewhere']);
    setSettingInFile('jsonConfigBackupUSBLocation', 'sdz8');
    expect(await text(request, `${API}/list`)).toContain(`"backup_filename":"${LOCAL}"`);
  });
});

test('a settings backup is answered for while the backup drive is mounted elsewhere', async ({ request }) => {
  const before = inPlayer('ls', BACKUPS).split('\n');
  try {
    await keepingSettings(async () => {
      standInMounts(['/dev/sdz8 /media/fpp-tests-elsewhere']);
      setSettingInFile('jsonConfigBackupUSBLocation', 'sdz8');
      const r = await request.post(API, { data: { backup_comment: 'fpp-tests drive in use', trigger_source: '' }, timeout: 120_000 });
      expect(JSON.parse(await r.text())).toMatchObject({ success: true, copied_to_usb: false });
    });
  } finally {
    for (const f of inPlayer('ls', BACKUPS).split('\n')) if (f.endsWith('.json') && !before.includes(f)) inPlayer('rm', '-f', `${BACKUPS}/${f}`);
  }
});

test('the backups on a drive are listed by name, without what else is in their folder', async ({ request }) => {
  const dir = `${DRIVE}/Automatic_Backups/config/backups`;
  inPlayer('sh', '-c', `mkdir -p ${dir}/blobs && echo '{}' > ${dir}/a.json && echo '{}' > ${dir}/b.JSON && echo x > ${dir}/notes.txt`);
  standInDrive('Linux rev 1.0 ext4 filesystem data');
  expect((JSON.parse(await text(request, `${API}/list/sdz8`)) as string[]).sort()).toEqual(['a.json', 'b.JSON']);
});

test('asked for the backups of a drive that is mounted elsewhere, the player gives a list or a reason', async ({ request }) => {
  standInMounts(['/dev/sdz8 /media/fpp-tests-elsewhere']);
  expect(await (await request.get(`${API}/list/sdz8`)).json()).toEqual([expect.stringContaining('mounted on')]);
});

test('a backup on a drive that is mounted elsewhere is not deleted, sent or restored, and the player keeps its copy', async ({ request }) => {
  await keepingSettings(async () => {
    localBackup();
    standInMounts(['/dev/sdz8 /media/fpp-tests-elsewhere']);
    setSettingInFile('jsonConfigBackupUSBLocation', 'sdz8');
    const refused = { Status: expect.stringContaining('mounted on'), file: LOCAL, dir: 'JsonBackupsAlternate' };
    expect(await (await request.get(`${API}/JsonBackupsAlternate/${LOCAL}`)).json()).toEqual(refused);
    expect(await (await request.delete(`${API}/JsonBackupsAlternate/${LOCAL}`)).json()).toEqual(refused);
    expect(inPlayer('ls', BACKUPS)).toContain(LOCAL);
    const restored = await (await request.post(`${API}/restore/JsonBackupsAlternate/${LOCAL}`, { data: 'all' })).json();
    expect(restored.Success, JSON.stringify(restored)).toBe(false);
    expect(restored.Message).toContain('mounted on');
    expect(inPlayer('sh', '-c', 'test -e /fpp_restored && echo there || true')).toBe('');
  });
});

const mountIt = async (request: APIRequestContext, where = 'fpp-tests-mnt') =>
  (await request.post(`/api/backups/devices/mount/sdz8/${where}`)).json();
const made = () => mountCalls().filter((c) => c.startsWith('mount '));

test('a FAT drive is mounted as the fpp user, so that a remote can write to it', async ({ request }) => {
  // The rsync daemon a remote's File Copy writes through is the fpp user, and
  // FAT keeps no owners (#2782).
  standInDrive('DOS/MBR boot sector, FAT (32 bit)');
  expect(await mountIt(request)).toEqual({ Status: 'OK', Message: 'Device (sdz8) mounted at (/mnt/fpp-tests-mnt)', MountLocation: '/mnt/fpp-tests-mnt' });
  expect(made()).toHaveLength(1);
  const ids = inPlayer('sh', '-c', 'id -u fpp 2>/dev/null || echo 500; id -g fpp 2>/dev/null || echo 500').trim().split('\n');
  expect(made()[0]).toMatch(new RegExp(`^mount -t auto -o \\S*,uid=${ids[0]},gid=${ids[1]} -- /dev/sdz8 /mnt/fpp-tests-mnt$`));
});

test('a btrfs drive is mounted as btrfs, and any other as ext4', async ({ request }) => {
  standInDrive('BTRFS Filesystem sectorsize 4096');
  expect((await mountIt(request)).Status).toBe('OK');
  expect(made()[0]).toMatch(/^mount -t btrfs -o \S*compress=zstd\S* -- \/dev\/sdz8 /);
  removeStandIns();
  inPlayer('rm', '-f', '/usr/local/bin/file');
  standInDrive('Linux rev 1.0 ext4 filesystem data');
  expect((await mountIt(request)).Status).toBe('OK');
  expect(made()[0]).toMatch(/^mount -t ext4 -o \S+ -- \/dev\/sdz8 /);
});

for (const [code, reason] of [[2, 'system error'], [4, 'internal mount bug'], [8, 'user interrupt'], [16, '/etc/mtab'], [32, 'mount failure']] as const) {
  test(`a drive whose mount ends with ${code} is an error that says "${reason}"`, async ({ request }) => {
    standInDrive('Linux rev 1.0 ext4 filesystem data', code);
    const answer = await mountIt(request);
    expect(answer.Status).toBe('Error');
    expect(answer.Error).toContain(reason);
  });
}

test('a mount somewhere that is no folder of /mnt, or of something that is no drive, is refused', async ({ request }) => {
  standInDrive('Linux rev 1.0 ext4 filesystem data');
  expect(await mountIt(request, 'a%20b')).toEqual({ Status: 'Error', Message: 'Invalid mount location' });
  expect(await (await request.post('/api/backups/devices/mount/loop0/fpp-tests-mnt')).json()).toEqual({ Status: 'Error', Message: 'Invalid device name' });
  expect(made()).toEqual([]);
});

test('File Copy backups kept in folders of a folder are listed too', async ({ request }) => {
  // The media folders of a backup are not backups.
  inPlayer('sh', '-c', 'mkdir -p /home/fpp/media/backups/fpp-tests-show/2025 /home/fpp/media/backups/fpp-tests-show/2026/music /home/fpp/media/backups/fpp-tests-show/sequences');
  const listed = (await (await request.get('/api/backups/list')).json() as string[]).filter((d) => d.startsWith('fpp-tests-show')).sort();
  expect(listed).toEqual(['fpp-tests-show', 'fpp-tests-show/2025', 'fpp-tests-show/2026']);
});
