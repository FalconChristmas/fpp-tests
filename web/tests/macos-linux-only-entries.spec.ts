import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { setSettingInFile, snapshotSettings } from './settings-file';

// What only an FPP device has stays off a Mac's pages: the Packages manager
// (apt), the SSH Shell link (a web shell on port 4200), the Settings Storage
// tab (partitions, SD cards and USB drives via lsblk and findmnt) and the
// setup wizard's SSH key box (/root's authorized_keys, read with sudo).
//
// Fix: "fix(macos): close platform gaps in outputs, audio, fonts and the UI" in fpp.  The control is the
// container's own platform, where all four are there.

test.skip(!container, 'sets the platform in /etc/fpp/platform inside the run-web.sh container');

const PLATFORM = '/etc/fpp/platform';
// config.php calls any platform its list doesn't know "Docker" while this
// marker is there, so a Mac is staged with it moved aside.
const MARKER = '/etc/fpp/container';
const ASIDE = '/etc/fpp/container.fpp-tests';
let savedPlatform = '';
let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  savedPlatform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null || true`);
});
test.afterEach(() => {
  restoreSettings();
  inPlayer('sh', '-c', savedPlatform ? `printf '%s' '${savedPlatform.trim()}' > ${PLATFORM}` : `rm -f ${PLATFORM}`);
  inPlayer('sh', '-c', `if [ -e ${ASIDE} ]; then mv ${ASIDE} ${MARKER}; fi`);
});

async function look(page: Page) {
  await page.goto('/settings.php?level=1');
  await page.locator('#settingsManagerTabs').waitFor({ state: 'visible', timeout: 15_000 });
  const packages = await page.locator('a.dropdown-item[href="packages.php"]').count();
  const shell = await page.locator('a[href$=":4200"]').count();
  const storage = await page.locator('#settings-storage-tab').count();
  await page.goto('/initialSetup.php');
  await page.locator('#sshKeysBlock').waitFor({ state: 'attached', timeout: 15_000 });
  const sshKeysShown = await page.evaluate(() => {
    const w = window as any;
    w.$('#uiLevel').val('1');
    w.updateSSHKeysVisibility();
    return !w.$('#sshKeysBlock').hasClass('d-none');
  });
  return { packages, shell, storage, sshKeysShown };
}

test('a Mac has no Packages, SSH Shell, Storage tab or wizard SSH keys', async ({ page }) => {
  setSettingInFile('uiLevel', '1');

  const here = await look(page);
  expect(here, `the control, on ${savedPlatform.trim() || 'the container'}`).toEqual(
    { packages: 1, shell: 1, storage: 1, sshKeysShown: true });

  inPlayer('sh', '-c', `printf MacOS > ${PLATFORM} && mv ${MARKER} ${ASIDE}`);
  expect(await look(page)).toEqual({ packages: 0, shell: 0, storage: 0, sshKeysShown: false });
});
