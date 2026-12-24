import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile, setSettingInFile, snapshotSettings } from './settings-file';

// The Storage tab's Mounted USB Device Actions: a drive left mounted (a copy
// that was cut short) is listed with where it is mounted and what holds it
// open, and Force Unmount frees it.  What a drive says about itself, and the
// names of files on it, come from whoever made it, so they are shown as text.
//
// The drive is a stand-in: a file called /dev/sdz5, and lsblk, findmnt,
// lsof, umount and nsenter scripts in /usr/local/bin that know it.

test.skip(!container, 'puts stand-in tools in the run-web.sh container');

const MARK = 'fpp-tests-unmount-stub';
const MOUNTED = '/tmp/fpp-tests-unmount-mounted';
const LOG = '/tmp/fpp-tests-unmount-calls.log';
const RC = '/tmp/fpp-tests-unmount.rc';
const EVIL = '<img src=x onerror=window.fppTestsPwned=1>';

const TOOLS: Record<string, string> = {
  lsblk: `case "$*" in
  "-bno SIZE /dev/sdz5") echo 34359738368; exit 0 ;;
  "-nro MOUNTPOINTS /dev/sdz5") cat ${MOUNTED} 2>/dev/null; exit 0 ;;
  "-dno MODEL /dev/sdz") echo '${EVIL}'; exit 0 ;;
  "-dno VENDOR /dev/sdz") echo "fpp-tests'"; exit 0 ;;
esac
exec /usr/bin/lsblk "$@"`,
  findmnt: `case "$*" in
  *"-S /dev/sdz5"|*"-- /dev/sdz5") cat ${MOUNTED} 2>/dev/null; exit 0 ;;
  *"--mountpoint /mnt/tmp_sdz5"|*"--mountpoint /tmp/smnt") [ -e ${MOUNTED} ] && echo /dev/sdz5; exit 0 ;;
esac
exec /usr/bin/findmnt "$@"`,
  lsof: `echo "rsync 4242 /mnt/tmp_sdz5/${EVIL}"`,
  umount: `echo "umount $*" >> ${LOG}
rc=$(cat ${RC} 2>/dev/null || echo 0); [ "$rc" = 0 ] && rm -f ${MOUNTED}; exit $rc`,
  nsenter: `if [ "$1 $2 $3" = "-m -t 1" ]; then shift 3; exec "$@"; fi
exec /usr/bin/nsenter "$@"`,
};

let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  setSettingInFile('uiLevel', '1'); // the Storage tab is an Advanced one
  for (const [tool, body] of Object.entries(TOOLS)) {
    const path = `/usr/local/bin/${tool}`;
    const real = inPlayer('sh', '-c', `test -e ${path} && ! grep -q ${MARK} ${path} && echo real || true`).trim();
    if (real) throw new Error(`${path} is a real program in the player; not replacing it`);
    putFile(path, `#!/bin/sh\n# ${MARK}\n${body}\n`);
    inPlayer('chmod', '755', path);
  }
  putFile(MOUNTED, '/mnt/tmp_sdz5\n');
  inPlayer('sh', '-c', `test ! -b /dev/sdz5 && touch /dev/sdz5; rm -f ${LOG} ${RC}; chmod 666 ${MOUNTED}`);
});
test.afterEach(() => {
  restoreSettings();
  inPlayer('sh', '-c', `for f in /usr/local/bin/*; do grep -q ${MARK} "$f" 2>/dev/null && rm -f "$f"; done
    test -b /dev/sdz5 || rm -f /dev/sdz5; rm -f ${MOUNTED} ${LOG} ${RC}`);
});

const calls = () => inPlayer('sh', '-c', `cat ${LOG} 2>/dev/null || true`).trim();

test('a drive left mounted is listed with what holds it open, as text, and Force Unmount frees it', async ({ page }) => {
  await page.goto('/settings.php?tab=Storage');
  const row = page.locator('#unmount_sdz5');
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(row.locator('#mounted-usb-name_sdz5')).toHaveText(`sdz5 - fpp-tests' - ${EVIL} - 32 GB`);
  await expect(row.locator('#mounted-usb-location_sdz5')).toHaveText(/Mounted\s+at: \/mnt\/tmp_sdz5/);
  await expect(row.locator('pre')).toHaveText(`rsync 4242 /mnt/tmp_sdz5/${EVIL}`);
  expect(await page.evaluate(() => (window as any).fppTestsPwned)).toBeUndefined();

  const answered = page.waitForResponse((r) => r.url().includes('/devices/unmount/'));
  await row.locator('input[value="Force Unmount"]').click();
  expect((await (await answered).json()).Status).toBe('OK');
  expect(calls()).toBe('umount -l -- /mnt/tmp_sdz5');
  await expect(row).toHaveCount(0);

  await page.reload();
  await expect(page.locator('body')).toContainText('No Mounted USB Detected.', { timeout: 15_000 });
});

test('a drive that could not be unmounted stays listed', async ({ page }) => {
  putFile(RC, '32');
  await page.goto('/settings.php?tab=Storage');
  const row = page.locator('#unmount_sdz5');
  await expect(row).toBeVisible({ timeout: 15_000 });
  const answered = page.waitForResponse((r) => r.url().includes('/devices/unmount/'));
  await row.locator('input[value="Force Unmount"]').click();
  expect((await (await answered).json()).Status).toBe('Error');
  await page.waitForFunction(() => (window as any).jQuery.active === 0); // the page has handled that answer
  await expect(row, 'a drive still mounted is shown as gone').toHaveCount(1, { timeout: 1_000 });
  await expect(page.locator('.modal.show')).toContainText('Unmount Failed');
});

// Regression: fpp 821de2504.
test('a drive that FPP itself is using is listed with no Force Unmount', async ({ page }) => {
  putFile(MOUNTED, '/home/fpp/media\n');
  await page.goto('/settings.php?tab=Storage');
  const row = page.locator('#unmount_sdz5');
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(row.locator('#mounted-usb-location_sdz5')).toContainText('/home/fpp/media');
  await expect(row.locator('#mounted-usb-action_sdz5')).toHaveText(/Can't be unmounted here/);
  await expect(row.locator('input[value="Force Unmount"]')).toHaveCount(0);
});

// Where a USB File Copy mounts its drive, and the lock it holds meanwhile.
const LOCK = '/run/fpp-filecopy-usb.lock';
const holdLock = () => inPlayer('sh', '-c', `flock ${LOCK} sleep 61.25 > /dev/null 2>&1 &
  for i in $(seq 50); do flock -n ${LOCK} true || exit 0; sleep 0.1; done; exit 1`);
const letGo = () => inPlayer('sh', '-c', "pkill -f '[s]leep 61.25' || true");

// Regression: fpp 4d00a938e.
test('a drive that a killed File Copy left mounted can be freed', async ({ page }) => {
  putFile(MOUNTED, '/tmp/smnt\n');
  await page.goto('/settings.php?tab=Storage');
  const row = page.locator('#unmount_sdz5');
  const answered = page.waitForResponse((r) => r.url().includes('/devices/unmount/'));
  await row.locator('input[value="Force Unmount"]').click({ timeout: 15_000 });
  expect((await (await answered).json()).Status).toBe('OK');
  expect(calls()).toBe('umount -l -- /tmp/smnt');
  await expect(row).toHaveCount(0);
});

// Regression: fpp 4d00a938e.
test('a drive that a File Copy is using is not unmounted', async ({ page }) => {
  putFile(MOUNTED, '/tmp/smnt\n');
  try {
    // One that starts once the page is open
    await page.goto('/settings.php?tab=Storage');
    const row = page.locator('#unmount_sdz5');
    const button = row.locator('input[value="Force Unmount"]');
    await expect(button).toBeVisible({ timeout: 15_000 });
    holdLock();
    await button.click();
    await expect(page.locator('.modal.show')).toContainText('A File Copy is using this drive');
    await expect(row).toHaveCount(1);
    // and one that was running already
    await page.reload();
    await expect(row.locator('#mounted-usb-action_sdz5')).toHaveText(/In use by a File Copy/, { timeout: 15_000 });
    await expect(button).toHaveCount(0);
    expect(calls()).toBe('');
  } finally {
    letGo();
  }
});
