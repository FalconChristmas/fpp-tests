import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';

// The banner for an FPP OS upgrade that is copied but not restarted into
// (www/menu.inc): SD/upgradeOS-part2.sh leaves the boot_id it ran in in
// /etc/fpp/fppos_copied (scenarios/test_os_upgrade_browser_gone.py).
//
// Regression: 8a3039f2f. The upgrade page of FPP before 10.2 dies with its
// browser, and the reboot with it: the player ran on with the old OS over the
// new files, and nothing said so.

test.skip(!container, 'writes /etc/fpp/fppos_copied inside the run-web.sh container');

const COPIED = '/etc/fpp/fppos_copied';
const FAILED = '/etc/fpp/fppos_copy_failed';
const banner = (page) => page.locator('.alert-danger', { hasText: 'still has to restart' });

const thisBoot = () => inPlayer('cat', '/proc/sys/kernel/random/boot_id').trim();
const put = (path: string, text: string) => inPlayer('sh', '-c', `printf '%s\\n' '${text}' > ${path}`);

test('an upgrade not restarted into yet asks for the restart, and offers it', async ({ page }) => {
  await keepingFile(FAILED, () => keepingFile(COPIED, async () => {
    inPlayer('rm', '-f', FAILED);
    put(COPIED, thisBoot());
    await page.goto('/index.php');
    await expect(banner(page)).toContainText('The FPP OS upgrade is installed');
    await expect(banner(page).getByRole('button', { name: 'Reboot' })).toBeVisible();
    await expect(banner(page)).not.toContainText('unplug');
  }));
});

test('after the restart the banner is gone', async ({ page }) => {
  await keepingFile(FAILED, () => keepingFile(COPIED, async () => {
    inPlayer('rm', '-f', FAILED);
    put(COPIED, '00000000-0000-0000-0000-fpptests0000');
    await page.goto('/index.php');
    await expect(page.locator('#programControl')).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
  }));
});

test('a later copy that failed is what the page tells of, not the restart', async ({ page }) => {
  await keepingFile(FAILED, () => keepingFile(COPIED, async () => {
    put(COPIED, thisBoot());
    put(FAILED, `v2026.12\troot filesystem\t${thisBoot()}\t1`);
    await page.goto('/index.php');
    await expect(page.locator('.alert-danger', { hasText: 'failed while copying the root filesystem' })).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
  }));
});

test('when the upgrade gave fpp a new uid, the banner says to unplug the power', async ({ page }) => {
  // The web server runs as a user that is gone: sudo refuses it a reboot.
  await keepingFile('/etc/passwd', () => keepingFile(FAILED, () => keepingFile(COPIED, async () => {
    inPlayer('rm', '-f', FAILED);
    put(COPIED, thisBoot());
    const uid = inPlayer('sh', '-c', "ps -eo uid,args | awk '/php-fpm: pool/ && !/awk/ { print $1; exit }'").trim();
    expect(uid, 'the web server\'s uid').toMatch(/^\d+$/);
    inPlayer('sed', '-i', '-E', `/^[^:]*:[^:]*:${uid}:/d`, '/etc/passwd');
    await page.goto('/index.php');
    await expect(banner(page)).toContainText('unplug the power');
    await expect(banner(page).getByRole('button', { name: 'Reboot' })).toHaveCount(0);
  })));
});
