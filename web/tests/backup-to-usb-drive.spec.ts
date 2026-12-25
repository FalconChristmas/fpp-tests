import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { BACKUPS, putFile, setSettingInFile, snapshotSettings } from './settings-file';

// A settings backup is also copied to the USB drive picked for them
// (jsonConfigBackupUSBLocation): the copy a user has left when the SD card
// dies.  DoJsonBackupToUSB() asks copystorage.php, which runs
// copy_settings_to_storage.sh.  The player can't mount and has no rsync, so
// those are stand-ins: the drive is a folder that umount files the copied
// backups away in.  (backup-usb-setting-unset-quiet.spec.ts: no drive picked.)

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const MARK = 'fpp-tests-usb-backup-stub';
const DRIVE = '/tmp/fpp-tests-usb-drive', MOUNTED = '/tmp/fpp-tests-usb-mounted';
const ASIDE = '/tmp/fpp-tests-usb-backups-aside';
const STUBS: Record<string, string> = {
  mount: `for a in "$@"; do mp="$a"; done
case "$*" in *"/dev/sdz5 /tmp/smnt") touch ${MOUNTED}; exit 0 ;; esac
exec /usr/bin/mount "$@"`,
  mountpoint: `case "$*" in *" /tmp/smnt") [ -e ${MOUNTED} ]; exit $? ;; esac
exec /usr/bin/mountpoint "$@"`,
  umount: `case "$*" in *" /tmp/smnt") [ -e ${MOUNTED} ] || exit 1
  cp -a /tmp/smnt/. ${DRIVE}/ && find /tmp/smnt -mindepth 1 -delete; rm -f ${MOUNTED}; exit 0 ;; esac
exec /usr/bin/umount "$@"`,
  // rsync ... -- SOURCE DEST, as the script calls it for JsonBackups.
  rsync: `while [ $# -gt 2 ]; do shift; done
exec cp -a "$1" "$2"/`,
};

let restore: () => void = () => {};
test.beforeEach(() => {
  restore = snapshotSettings();
  for (const [tool, script] of Object.entries(STUBS)) {
    const path = `/usr/local/bin/${tool}`;
    const real = inPlayer('sh', '-c', `test -e ${path} && ! grep -q ${MARK} ${path} && echo real || true`).trim();
    if (real === 'real') throw new Error(`${path} is a real program in the player; not replacing it`);
    putFile(path, `#!/bin/sh\n# ${MARK}\n${script}\n`);
    inPlayer('chmod', '755', path);
  }
  // Earlier tests' backups are set aside: the rotation prunes at 60.
  inPlayer('sh', '-c', `rm -rf ${DRIVE} ${MOUNTED} ${ASIDE} /tmp/smnt && mkdir ${DRIVE} ${ASIDE} && mkdir -p ${BACKUPS} && ` +
    `find ${BACKUPS} -mindepth 1 -maxdepth 1 -exec mv {} ${ASIDE}/ \\;`);
});
test.afterEach(() => {
  restore();
  inPlayer('sh', '-c', `for t in ${Object.keys(STUBS).join(' ')}; do f=/usr/local/bin/$t; grep -q ${MARK} $f 2>/dev/null && rm -f $f; done; ` +
    `find ${BACKUPS} -mindepth 1 -delete; find ${ASIDE} -mindepth 1 -maxdepth 1 -exec mv {} ${BACKUPS}/ \\; ; rm -rf ${DRIVE} ${MOUNTED} ${ASIDE} /tmp/smnt`);
});

async function backup(request: APIRequestContext, drive: string) {
  setSettingInFile('jsonConfigBackupUSBLocation', drive);
  const r = await request.post('/api/backups/configuration', { data: { backup_comment: 'fpp-tests to usb', trigger_source: '' }, timeout: 120_000 });
  const made = await r.json();
  expect(made.success, JSON.stringify(made)).toBe(true);
  return made;
}
const names = (dir: string) => inPlayer('sh', '-c', `ls ${dir} 2>/dev/null || true`).split('\n').filter((n) => n.endsWith('.json'));

test('a settings backup is copied to the USB drive picked for them', async ({ request }) => {
  const made = await backup(request, 'sdz5');
  expect(made.copied_to_usb).toBe(true);
  const here = names(BACKUPS);
  expect(here, 'the control: a backup was made').toHaveLength(1);
  expect(names(`${DRIVE}/Automatic_Backups/config/backups`), 'the backup is not on the drive').toEqual(here);
  expect(inPlayer('cat', `${DRIVE}/Automatic_Backups/config/backups/${here[0]}`)).toContain('fpp-tests to usb');
});

test('a settings backup is not said to be on a USB drive that could not be mounted', async ({ request }) => {
  test.fail(true, 'DoJsonBackupToUSB() takes any answer from copystorage.php for a copy made (www/common.php)');
  // Pulled out, or it has another name since the last boot.
  const made = await backup(request, 'sdz9');
  expect(names(BACKUPS), 'the control: a backup was made').toHaveLength(1);
  expect(made.copied_to_usb).toBe(false);
});
