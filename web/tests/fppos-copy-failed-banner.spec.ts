import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';

// The banner every page shows after an FPP OS upgrade whose copy did not
// finish (www/menu.inc), read from the marker SD/upgradeOS-part2.sh leaves
// in /etc/fpp/fppos_copy_failed: "<image version>\t<what failed, or
// interrupted>\t<boot_id>\t<part2's pid>".  The boot_id says whether the
// player has rebooted since (no clock: many players have no RTC or network
// time); the pid hides the banner while that part2 is still copying.
//
// Feature: dba012480 ("fix(upgradeOS): warn in the UI until a failed or
// interrupted OS copy is redone"). A copy that failed partway left a running
// player on a half-copied OS, and nothing in the UI said so.

test.skip(!container, 'writes /etc/fpp/fppos_copy_failed inside the run-web.sh container');

const MARKER = '/etc/fpp/fppos_copy_failed';
const LOG = '/home/fpp/media/logs/fpp_system_upgrades.log';
const banner = (page) => page.locator('.alert-danger', { hasText: 'The FPP OS upgrade' });

function bootId(): string {
  return inPlayer('cat', '/proc/sys/kernel/random/boot_id').trim();
}

function marker(what: string, boot: string, pid = '1') {
  inPlayer('sh', '-c', `printf 'v2026.12\\t%s\\t%s\\t%s\\n' '${what}' '${boot}' '${pid}' > ${MARKER}`);
}

test('a failed copy on this boot says not to reboot, and links the About page and the upgrade log', async ({ page }) => {
  await keepingFile(MARKER, () => keepingFile(LOG, async () => {
    inPlayer('sh', '-c', `mkdir -p $(dirname ${LOG}); echo 'fpp-tests: rsync failed on etc' >> ${LOG}`);
    marker('boot partition, root filesystem', bootId());
    await page.goto('/index.php');
    await expect(banner(page)).toContainText('upgrade to v2026.12 failed while copying the boot partition and the root filesystem');
    await expect(banner(page)).toContainText('Do not reboot it');
    await expect(banner(page).locator('a[href="about.php"]')).toHaveCount(1);
    await banner(page).getByRole('link', { name: 'upgrade log' }).click();
    const dialog = page.locator('#fileViewerDialog');
    await expect(dialog).toContainText('fpp_system_upgrades.log');
    await expect(dialog.locator('#fileViewerText')).toContainText('fpp-tests: rsync failed on etc', { timeout: 15_000 });
  }));
});

test('after a reboot the banner says the player started on a partly copied OS', async ({ page }) => {
  await keepingFile(MARKER, async () => {
    marker('interrupted', '00000000-0000-0000-0000-fpptests0000');
    await page.goto('/index.php');
    await expect(banner(page)).toContainText('stopped before it finished copying the new OS');
    await expect(banner(page)).toContainText('has since started on a partly copied OS');
    await expect(banner(page)).not.toContainText('Do not reboot');
  });
});

test('no banner while the part2 that wrote the marker is still copying', async ({ page }) => {
  // part2 writes "interrupted" before it copies anything: until it ends,
  // the navbar's update spinner is the whole story.  Stood in for by a
  // script of that name, run the way part1 runs part2 (from its #!).
  const script = '/tmp/fpp-tests-copy-failed/upgradeOS-part2.sh';
  inPlayer('sh', '-c', `mkdir -p $(dirname ${script}) && printf '#!/bin/bash\\nsleep 120\\n' > ${script} && chmod +x ${script}`);
  const pid = inPlayer('sh', '-c', `setsid ${script} >/dev/null 2>&1 < /dev/null & echo $!`).trim();
  try {
    await keepingFile(MARKER, async () => {
      marker('interrupted', bootId(), pid);
      await page.goto('/index.php');
      await expect(page.locator('#programControl')).toBeVisible();
      await expect(banner(page)).toHaveCount(0);

      // Control: the same marker once that part2 has gone.
      inPlayer('kill', pid);
      await page.goto(`/index.php?fpp-tests=${Date.now()}`);
      await expect(banner(page)).toContainText('stopped before it finished copying the new OS');
    });
  } finally {
    inPlayer('sh', '-c', `kill ${pid} 2>/dev/null; rm -rf $(dirname ${script})`);
  }
});

test('a marker whose pid is some other process still shows the banner', async ({ page }) => {
  // A pid reused by something that is not part2 (here the container's init)
  // does not hide it.
  await keepingFile(MARKER, async () => {
    marker('root filesystem', bootId(), '1');
    await page.goto('/index.php');
    await expect(banner(page)).toContainText('failed while copying the root filesystem');
  });
});

test('no marker, no banner', async ({ page }) => {
  await keepingFile(MARKER, async () => {
    inPlayer('rm', '-f', MARKER);
    await page.goto('/index.php');
    await expect(page.locator('#programControl')).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
  });
});
